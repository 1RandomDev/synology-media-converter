const fs = require('fs');
const readline = require('readline');
const { basename, join, resolve } = require('path');
const { Readable } = require('stream');
const { finished } = require('stream/promises');
const childProcess = require('child_process');
const config = require('./config.json');

// Relative paths are resolved against the app directory because cron uses a different working directory
const DATA_DIR = resolve(__dirname, process.env.DATA_DIR || 'data');
const SESSIONS_FILE = join(DATA_DIR, 'sessions.json');
const MAX_OTP_ATTEMPTS = 3;
const AUTH_ERROR_OTP_REQUIRED = 403;
const AUTH_ERROR_OTP_INVALID = 404;
const SESSION_ERRORS = [106, 107, 119]; // Session timeout, interrupted by duplicate login, SID not found

function getSessionKey(account) {
    return `${account.username}@${account.url}`;
}

function loadSessions() {
    try {
        return JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
    } catch(err) {
        if(err.code != 'ENOENT') console.error(`Ignoring unreadable session file ${SESSIONS_FILE}:`, err.message);
        return {};
    }
}

function saveDeviceId(account, deviceId) {
    try {
        const sessions = loadSessions();
        sessions[getSessionKey(account)] = { deviceId };
        fs.mkdirSync(DATA_DIR, { recursive: true });
        // Write to a separate file first so that a crash can't leave a truncated session file behind
        fs.writeFileSync(SESSIONS_FILE+'.tmp', JSON.stringify(sessions, null, 4), { mode: 0o600 });
        fs.renameSync(SESSIONS_FILE+'.tmp', SESSIONS_FILE);
    } catch(err) {
        console.error(`Saving session to ${SESSIONS_FILE} failed, accounts with 2FA will require a new code on the next run:`, err.message);
    }
}

async function requestLogin(account, { deviceId = '', otpCode = '' }) {
    const res = await fetch(account.url+'/webapi/entry.cgi', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/x-www-form-urlencoded'
        },
        body: new URLSearchParams({
            api: 'SYNO.API.Auth',
            version: 7,
            method: 'login',
            enable_syno_token: 'yes',
            enable_device_token: 'yes',
            format: 'sid',
            device_name: 'SynologyMediaConverter',
            device_id: deviceId,
            account: account.username,
            passwd: account.password,
            otp_code: otpCode
        })
    });
    return await res.json();
}

async function login(account) {
    const savedDeviceId = loadSessions()[getSessionKey(account)]?.deviceId;
    // Older versions stored the device ID in the config file
    const deviceId = savedDeviceId || account.deviceId;

    let res = await requestLogin(account, { deviceId });
    if(res.error?.code == AUTH_ERROR_OTP_REQUIRED && deviceId) {
        console.log(`Saved 2FA device of ${account.username} is no longer accepted`);
    }
    for(let attempt = 1; [AUTH_ERROR_OTP_REQUIRED, AUTH_ERROR_OTP_INVALID].includes(res.error?.code) && attempt <= MAX_OTP_ATTEMPTS; attempt++) {
        if(attempt > 1) console.log('Invalid OTP code');
        const otpCode = await readLine(`Account ${account.username} requires 2FA, please enter OTP code: `);
        if(otpCode === null) {
            throw new Error(`Account ${account.username} requires a 2FA code but there is no interactive terminal. `
                +'Run the script once manually to enter it: docker exec -it <container> node /app/main.js');
        }
        res = await requestLogin(account, { otpCode: otpCode.trim() });
    }
    if(!res.success) throw new Error('Authentication failed with error '+JSON.stringify(res.error));

    const newDeviceId = res.data.device_id || deviceId;
    if(newDeviceId && newDeviceId != savedDeviceId) saveDeviceId(account, newDeviceId);

    return {
        account,
        url: account.url,
        did: newDeviceId,
        sid: res.data.sid,
        synoToken: res.data.synotoken
    };
}

// Returns the parsed JSON response, or the raw response if a file was requested and DSM sent one
async function apiRequest(session, { query, body, expectFile = false }) {
    for(let retried = false; ; retried = true) {
        const res = await fetch(session.url+'/webapi/entry.cgi'+(query ? '?'+new URLSearchParams(query) : ''), {
            method: body ? 'POST' : 'GET',
            headers: {
                'X-Syno-Token': session.synoToken,
                'Cookie': `did=${session.did}; id=${session.sid}`
            },
            body
        });
        if(expectFile && !res.headers.get('content-type')?.includes('json')) return res;

        const json = await res.json();
        if(json.success || retried || !SESSION_ERRORS.includes(json.error?.code)) return json;

        // Sessions can time out while a long video is being converted
        console.log('Session expired, logging in again');
        Object.assign(session, await login(session.account));
    }
}

async function checkConversionNeeded(session) {
    const res = await apiRequest(session, {
        body: new URLSearchParams({
            api: 'SYNO.Foto.Upload.ConvertedFile',
            version: 3,
            method: 'list_convert_needed',
            type: '["photo","video","live_video"]',
            preset: 'windows'
        })
    });
    if(!res.success) throw new Error('Requesting conversion needed failed with error '+JSON.stringify(res.error));
    return res.data.list;
}

async function downloadFile(session, unitId, savePath) {
    const res = await apiRequest(session, {
        query: {
            api: 'SYNO.Foto.Download',
            version: 1,
            method: 'download',
            unit_id: '['+unitId+']'
        },
        expectFile: true
    });
    if(!(res instanceof Response)) throw new Error(`Download of file ${unitId} failed with error `+JSON.stringify(res.error));
    const fileStream = fs.createWriteStream(savePath, { flags: 'w' });
    await finished(Readable.fromWeb(res.body).pipe(fileStream));
}

async function uploadFiles(session, unitId, filePaths) {
    const form = new FormData();
    form.set('api', 'SYNO.Foto.Upload.ConvertedFile');
    form.set('version', '3');
    form.set('method', 'upload');
    form.set('unit_id', unitId);
    for(const name in filePaths) {
        const path = filePaths[name];
        // Must be a Blob, the built-in FormData converts streams to the string "[object Object]".
        // DSM responds with success even if a file is missing, so this would fail silently.
        const file = await fs.openAsBlob(path, { type: path.endsWith('.mp4') ? 'video/mp4' : 'image/jpeg' });
        form.set(name, file, basename(path));
    }

    const res = await apiRequest(session, { body: form });
    if(!res.success) throw new Error(`Upload of file ${unitId} failed with error `+JSON.stringify(res.error));
}

async function setBroken(session, unitId) {
    if(process.env.EXIT_ON_FAIL == 'true') {
        throw new Error('Exit on broken file is enabled.');
    }

    const res = await apiRequest(session, {
        query: {
            api: 'SYNO.Foto.Upload.ConvertedFile',
            version: 3,
            method: 'set_broken',
            id: '['+unitId+']',
            type: '["photo","video"]' // TODO: only set affacted types broken
        }
    });
    if(!res.success) throw new Error(`Marking file ${unitId} as broken failed with error `+JSON.stringify(res.error));
}

function executeCommand(cmd, args) {
    return new Promise((resolve, reject) => {
        const proc = childProcess.spawn(cmd, args);
        //console.log(cmd, args.join(' '));

        let buffer = '', errbuffer = '';
        proc.stdout.on('data', data => buffer += data);
        proc.stderr.on('data', data => errbuffer += data);

        proc.on('close', code => {
            if(code != 0) {
                reject(new Error(errbuffer.trim()));
                return;
            }
            resolve(buffer);
        });
        proc.on('error', err => reject(new Error(err)));
    });
}

async function processVideo(srcPath, needThumbnails, needVideo) {
    // Sizes (fit short edge): SM 240    M 320    XL 1280    H264 720
    let dimensions = await executeCommand('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height:stream_side_data=rotation', '-of', 'flat', srcPath]);
    dimensions = {
        width: dimensions.match(/width=(.+)/)[1],
        height: dimensions.match(/height=(.+)/)[1],
        rotation: dimensions.match(/rotation=(.+)/)?.[1],
    };
    if(dimensions.rotation == '90' || dimensions.rotation == '-90') {
        [dimensions.width, dimensions.height] = [dimensions.height, dimensions.width];
        delete dimensions.rotation;
    }
    const landscape = dimensions.width > dimensions.height;

    let thumbs = {};
    if(needVideo) thumbs['film_h264'] = 720;
    if(needThumbnails) {
        thumbs['thumb_sm'] = 240;
        thumbs['thumb_m'] = 320;
        thumbs['thumb_xl'] = 1280;
    }
    for(const thumbType in thumbs) {
        const maxSize = thumbs[thumbType];
        const scale = landscape ? `'-2:min(${maxSize},ih)'` : `'min(${maxSize},iw):-2'`;
        let newPath = srcPath.replace(/\..+$/, '')+'-'+thumbType;
        
        if(thumbType != 'film_h264') {
            newPath += '.jpg';
            await executeCommand('ffmpeg', ['-v', 'error', '-y', '-i', srcPath, '-filter:v', 'thumbnail,scale='+scale, '-frames:v', '1', newPath]);
        } else {
            newPath += '.mp4';
            if(process.env.USE_VAAPI == 'true') {
                await executeCommand('ffmpeg', ['-v', 'error', '-y', '-hwaccel', 'vaapi', '-hwaccel_output_format', 'vaapi', '-i', srcPath, '-filter:v', 'scale_vaapi='+scale, '-c:v', 'h264_vaapi', '-preset', 'slow', newPath]);
            } else {
                await executeCommand('ffmpeg', ['-v', 'error', '-y', '-i', srcPath, '-filter:v', 'scale='+scale, '-c:v', 'h264', '-preset', 'slow', newPath]);
            }
        }
        thumbs[thumbType] = newPath;
    }
    return thumbs;
}

async function processImage(srcPath) {
    let thumbs = {
        thumb_sm: 240,
        thumb_m: 320,
        thumb_xl: 1280
    };

    for(const thumbType in thumbs) {
        const maxSize = thumbs[thumbType];
        let newPath = srcPath.replace(/\..+$/, '')+'-'+thumbType+'.jpg';
        await executeCommand('magick', ['convert', srcPath, '-resize', `${maxSize}x${maxSize}^>`, newPath]);
        thumbs[thumbType] = newPath;
    }
    return thumbs;
}

async function cleanupFiles(filePaths) {
    for(const path of Object.values(filePaths)) {
        await fs.promises.unlink(path);
    }
}

// Resolves to null if the input ends before a line was entered, e.g. when started by cron
function readLine(prompt) {
    return new Promise(resolve => {
        const rl = readline.createInterface({
            input: process.stdin,
            output: process.stdout
        });
        rl.question(prompt, text => {
            resolve(text);
            rl.close();
        });
        rl.on('close', () => resolve(null));
    });
}


(async () => {
    if(!fs.existsSync('tmp')) {
        fs.mkdirSync('tmp');
    }

    for(const account of config.accounts) {
        try {
            console.log(`Logging in as ${account.username} on ${account.url}`);
            const session = await login(account);

            const attemptedUnits = new Set();
            checkLoop: while(true) {
                console.log('Checking if conversion is needed');
                const allNeeded = await checkConversionNeeded(session);
                const conversionNeeded = allNeeded.filter(fileInfo => !attemptedUnits.has(fileInfo.unit_id));
                if(conversionNeeded.length == 0) {
                    if(allNeeded.length == 0) {
                        console.log('Finished, no files for conversion left');
                    } else {
                        console.warn(`Finished, ${allNeeded.length} file(s) were not converted:`);
                        for(const fileInfo of allNeeded) console.warn(`- "${fileInfo.filename}" (${fileInfo.unit_id})`);
                    }
                    break;
                }
                
                for(const fileInfo of conversionNeeded) {
                    attemptedUnits.add(fileInfo.unit_id);
                    try {
                        console.log(`Converting file "${fileInfo.filename}" (${fileInfo.unit_id})`);
                        const srcPath = 'tmp/'+fileInfo.filename;
                        let filePaths = {};
                        
                        await downloadFile(session, fileInfo.unit_id, srcPath);
                        try {
                            switch(fileInfo.type) {
                                case 0:
                                    filePaths = await processImage(srcPath);
                                    break;
                                case 1:
                                    filePaths = await processVideo(srcPath, fileInfo.need_thumbnail, fileInfo.need_video);
                                    break;
                            }
                        } catch(err) {
                            console.error('Marking file as broken:', err);
                            await setBroken(session, fileInfo.unit_id);
                            continue;
                        }
                        await uploadFiles(session, fileInfo.unit_id, filePaths);
                        filePaths['src'] = srcPath;
                        await cleanupFiles(filePaths);
                    } catch(err) {
                        console.error(err);
                        break checkLoop;
                    }
                }
            }
        } catch(err) {
            // Continue with the next account
            console.error(err);
        }
    }

    // Clean up left temp files
    const files = fs.readdirSync('tmp');
    files.forEach(file => {
        fs.unlinkSync('tmp/'+file);
    });
})();
