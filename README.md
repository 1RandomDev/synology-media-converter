# synology-media-converter

> [!NOTE]
> This project is not officially affiliated with Synology.

Since DSM version 7.2.2 Synology has removed the ability to generate thumbnails, transcode videos to H264 and display HEIC files in Synology Photos due to licensing restrictions. As an official solution they provide a tool called Synology Image Assistant which requires a computer and is only available for Windows and macOS. This project aims to restore the old way how Photos worked by providing a script that can be directly run on the NAS (or any other device that supports Docker) and automatically converts newly added media every night.

## Installation

**Container Manager:**\
You can easily install the service via the [Container manager](https://www.synology.com/de-de/dsm/feature/container-manager) by importing the file `ContainerManager_synology-media-converter.json` in the GUI. Before importing, create the following folder layout in the shared folder `docker`:
```
docker/
└── synology-media-converter/
    ├── config.json    # Accounts, see "Configuration" below
    └── data/          # Session data, initially empty
```
If you want to use a different location, edit the host volume paths at the very bottom of the preset file.

**Docker CLI:**
```bash
docker run -d --name=synology-media-converter \
    --network=host \
    -v <config_file>:/app/config.json:ro \
    -v synology-media-converter-data:/data \
    -e TZ=<timezone> \
    -e CRON_INTERVAL="0 1 * * *" \
    -e USE_VAAPI=true \
    --device /dev/dri/renderD128 \
    ghcr.io/1randomdev/synology-media-converter
```

## Configuration
Example config for 2 users on the same device:
```json
{
    "accounts": [
        {
            "url": "http://192.168.1.10:5000",
            "username": "user1",
            "password": "secret"
        },
        {
            "url": "http://192.168.1.10:5000",
            "username": "user2",
            "password": "secret"
        }
    ]
}
```

### Two-factor authentication
Accounts with 2FA enabled have to be authorized once by running the script manually and entering the OTP code:
```bash
docker exec -it synology-media-converter /app/run.sh
```
The device is then remembered in `sessions.json` inside the data directory, so make sure that `/data` is a named volume or a mounted folder, otherwise it is lost when the container is recreated.

## Environment Variables

| Variable | Description | Default |
| -------- | ----------- | ------- |
| TZ | Current timezone, necessary for crontab to use the correct time. [List](https://en.wikipedia.org/wiki/List_of_tz_database_time_zones) of supported Timezones. | UTC |
| CRON_INTERVAL | Crontab interval that defines how often the script will be executed. [Crontab Generator](https://crontab.guru/) | `0 1 * * *` (Every day at 1am) |
| SINGLE_RUN | Only run the script once instead of using cron. Auto restart of the container must be disabled. | false |
| EXIT_ON_FAIL | Exit on conversion errors instead of permanently marking the affected file as broken. Usually only used for testing purposes. | false |
| PUID | ID of the user that runs the script. The config file must be readable by this user, ownership of the data directory is adjusted automatically. If not set, the script runs as root. | |
| PGID | ID of the group that runs the script, only used together with `PUID`. | Same as `PUID` |
| DATA_DIR | Directory in which the session data is stored. Relative paths are resolved against the app directory. | `/data` in the container, otherwise `./data` |
| USE_VAAPI | Enable hardware acceleration via VAAPI. For more info see [Hardware Acceleration](#hardware-acceleration). | false |

## Hardare Acceleration
Hardware transcoding to x264 is currently supported on Intel and AMD Graphics using VAAPI, which is what's available on most DiskStation models. To enable hardware acceleration add the environment variable `USE_VAAPI=true` and pass through the VAAPI device via `--device /dev/dri/renderD128`. The right permissions will be set automatically on startup.
