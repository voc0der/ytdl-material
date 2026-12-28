<h1>
  <img src="./src/assets/images/logo_64px.png" alt="ytdl-material logo" width="32" />
  ytdl-material
</h1>

[![Since](https://img.shields.io/badge/since-03%2F07%2F2026-2563EB?style=flat-square&logo=github&logoColor=white)](https://github.com/voc0der/ytdl-material)
[![Docker Pulls](https://img.shields.io/docker/pulls/voc0der/ytdl-material?label=pulls&style=flat-square&logo=docker)](https://hub.docker.com/r/voc0der/ytdl-material)
[![Image Size](https://img.shields.io/docker/image-size/voc0der/ytdl-material?sort=date&label=size&style=flat-square&logo=docker)](https://hub.docker.com/r/voc0der/ytdl-material)
[![Frontend coverage](https://img.shields.io/badge/frontend%20coverage-100%25-brightgreen?style=flat-square&logo=typescript)](https://github.com/voc0der/ytdl-material/blob/main/CONTRIBUTING.md#coverage)
[![Issues](https://img.shields.io/github/issues/voc0der/ytdl-material?style=flat-square&logo=github)](https://github.com/voc0der/ytdl-material/issues)
[![License](https://img.shields.io/github/license/voc0der/ytdl-material?label=&style=flat-square&logo=opensourceinitiative)](https://github.com/voc0der/ytdl-material/blob/main/LICENSE.md)
[![Version](https://img.shields.io/github/v/release/voc0der/ytdl-material?display_name=tag&label=&style=flat-square&logo=github)](https://github.com/voc0der/ytdl-material/releases/latest)
[![CI](https://img.shields.io/github/actions/workflow/status/voc0der/ytdl-material/build.yml?branch=main&label=CI&style=flat-square&logo=githubactions)](https://github.com/voc0der/ytdl-material/actions/workflows/build.yml)

Download and watch video and audio from a web app you host yourself. Paste a link to download something, or subscribe to channels and playlists and new uploads show up automatically. Everything goes into a library you can watch from any browser, solo or together. It runs on [yt-dlp](https://github.com/yt-dlp/yt-dlp), which it installs and updates for you. See the [full feature list](https://voc0der.github.io/ytdl-material/features/).

**[Documentation](https://voc0der.github.io/ytdl-material/)** · [Quick start](https://voc0der.github.io/ytdl-material/getting-started/quick-start/) · [Troubleshooting](https://voc0der.github.io/ytdl-material/reference/troubleshooting/)

<hr>

<img src="./docs/images/readme-home.png" width="1000" alt="ytdl-material interface">
<br>
<sub>More screenshots in the <a href="https://voc0der.github.io/ytdl-material/gallery/">gallery</a>.</sub>

## Setup

### Docker

1. Download [docker-compose.yml](https://github.com/voc0der/ytdl-material/blob/main/docker-compose.yml):

```bash
curl -L https://raw.githubusercontent.com/voc0der/ytdl-material/refs/heads/main/docker-compose.yml -o docker-compose.yml
```

2. Start it:

```bash
docker compose pull   # if needed
docker compose up -d
```

Docker environment variables: [reference](https://voc0der.github.io/ytdl-material/reference/environment/). See the [NAS and ARM host guide](https://voc0der.github.io/ytdl-material/deployment/platforms/) for host-specific instructions.

#### Migration
For an existing installation, follow the [migration guide](https://voc0der.github.io/ytdl-material/deployment/migration/) before replacing your Compose file or changing database engines.

#### Build manually
See the [install and build guide](./install-and-build.md).

## Contributing

Review [CONTRIBUTING.md](./CONTRIBUTING.md) for contributor guidelines; pull requests and issues for bugs or feature requests are welcome.

<a href="https://github.com/voc0der/ytdl-material/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=voc0der/ytdl-material&columns=24" width="610" alt="Contributors" />
</a>

## Legal Disclaimer

This project is in no way affiliated with Google LLC, Alphabet Inc. or YouTube (or their subsidiaries) nor endorsed by them.
