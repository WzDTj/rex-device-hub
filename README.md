# Rex Device Hub

View and control iOS and Android simulators directly in a [Rex](https://www.superlogical.com/rex) terminal pane.

Rex Device Hub streams the display of a running simulator to a terminal using the Kitty graphics protocol and forwards input events back to the device. Use it alongside an editor, shell, or coding agent, locally or through a remote Rex session.

> **Status:** Experimental. Both capture backends have been tested on macOS; iPhone client compatibility and remote interaction performance are still being validated.

## Features

- iOS Simulator and Android Emulator support from a single CLI.
- Live display capture, single-pointer touch input, and keyboard input.
- Automatic image fitting and orientation-aware coordinate mapping.
- Configurable frame rate and image resolution.
- Connection cleanup without stopping the simulator or modifying Rex configuration.
- Framework-agnostic: works with native apps, React Native, Flutter, and other apps running on supported simulators.

## Requirements

| Component | Requirement |
| --- | --- |
| Host | macOS, Node.js 22 or later |
| Terminal | Rex with Kitty graphics and terminal mouse reporting support |
| iOS | Xcode with an installed Simulator runtime |
| Android | Android SDK Platform-Tools, Android Emulator, and FFmpeg available on `PATH` |

No Expo project, EAS subscription, or additional remote-desktop server is required.

## Installation

```sh
git clone https://github.com/WzDTj/rex-device-hub.git
cd rex-device-hub
npm ci
```

## Quick start

Start a simulator in Xcode, Device Hub, Android Studio, or the corresponding command-line tools. Then list the available devices:

```sh
node src/cli.mjs --list
```

Open a preview in a new Rex split:

```sh
# iOS
rex split --label "iOS" -- node "$PWD/src/cli.mjs" ios

# Android
rex split --label "Android" -- node "$PWD/src/cli.mjs" android
```

To render into the current pane, run `node src/cli.mjs ios` or `node src/cli.mjs android` directly. When multiple matching devices are running, select one interactively or pass its ID:

```sh
node src/cli.mjs android emulator-5554
```

For remote use, open the same Rex session on the client device. Capture and input are handled on the host; Rex transports the terminal pane.

## Usage

```text
rex-device-hub [ios|android] [device-id]
rex-device-hub --list [ios|android]
```

| Option | Description | Default |
| --- | --- | --- |
| `-l`, `--list` | List available devices without booting them | |
| `--fps <n>` | Target frame rate, 1–60 | `10` |
| `--max-dimension <n>` | Maximum frame width or height in pixels, 64–4096 | `640` |
| `-h`, `--help` | Show command help | |

For bandwidth-constrained connections, reduce the frame rate and maximum dimension:

```sh
node src/cli.mjs ios --fps 5 --max-dimension 480
```

Click or drag within the preview to send touch input. Type to forward text and supported keys. Press **Ctrl+C** or **Ctrl+Q** to close the preview.

## Architecture

```mermaid
flowchart LR
    IOS[iOS Simulator] <-->|CoreSimulator| SIM[serve-sim]
    AND[Android Emulator] <-->|ADB / scrcpy| EMU[serve-emu]
    SIM <-->|MJPEG / WebSocket| CLI[Rex Device Hub]
    EMU <-->|H.264 / input| CLI
    CLI <-->|Kitty graphics / terminal input| REX[Rex pane]
```

The iOS backend uses [Expo Device Hub](https://github.com/expo/expo-device-hub) to capture simulator frames and send native input events. The Android backend reuses its [scrcpy](https://github.com/Genymobile/scrcpy)-based capture and control implementation. Frames are normalized to PNG and rendered via the [Kitty graphics protocol](https://sw.kovidgoyal.net/kitty/graphics-protocol/).

The iOS helper binds to a random loopback port and requires an ephemeral session token. Android uses the local, authorized ADB connection. No additional public listening port is required. The Android backend downloads a pinned, checksum-verified scrcpy server on first use if it is not cached.

## Limitations

- Only already-running simulators and emulators are supported; physical devices are not supported.
- Input support depends on the terminal client's mouse and keyboard reporting capabilities. Multi-touch gestures and audio forwarding are not implemented.
- Terminal images are transmitted as PNG frames, so performance depends on bandwidth, resolution, and frame rate.
- iOS capture depends on Xcode-compatible native helpers and may require updates after Xcode releases.

## Development

```sh
npm ci
npm test
```

The test suite covers device discovery, frame decoding, input mapping, terminal rendering, authentication, and process lifecycle. It does not require running simulators.

## Acknowledgements

- [Rex](https://www.superlogical.com/rex) for terminal multiplexing and remote sessions.
- [Expo Device Hub](https://github.com/expo/expo-device-hub) for the simulator capture and input backends.
- [scrcpy](https://github.com/Genymobile/scrcpy) for Android screen capture and control.
- [Kitty graphics protocol](https://sw.kovidgoyal.net/kitty/graphics-protocol/) for in-terminal image rendering.
