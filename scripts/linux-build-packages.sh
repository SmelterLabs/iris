#!/bin/sh
# Installs what the desktop app needs to build on Ubuntu 24.04 or Debian 13 and later.
set -e
sudo apt-get update
sudo apt-get install -y \
  libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev libxdo-dev libssl-dev \
  libpipewire-0.3-dev libgbm-dev libegl-dev libclang-dev libdbus-1-dev patchelf
