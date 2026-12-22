# rex-device-hub

在 Mac mini 的 Rex 窗格里看 **iOS Simulator 或 Android Emulator**，用同一窗格点按、拖动、输入文字。出门只需用 iPhone 上的 Rex 连回这个会话，不必共享整张 Mac 桌面。模拟器和 App 始终运行在 Mac 上。

这是一个独立 Node CLI，不是 Rex 插件，不依赖 Rex Native Sim，也不要求被测 App 使用 Expo。它不提供浏览器入口，不需要订阅 EAS 或把模拟器端口开放到公网。

## 快速使用

在 Mac 上先从 Simulator 或 Android Studio 启动要看的设备，再进入项目：

```sh
cd ~/WorkSpace/rex-device-hub
npm ci                    # 首次安装或锁文件变动时运行，平时不用
node src/cli.mjs --list
```

在现有 Rex 窗格中执行下面**其中一条**，旁边会新开一个模拟器窗格：

```sh
rex split --label "Android" -- node "$PWD/src/cli.mjs" android
rex split --label "iOS" -- node "$PWD/src/cli.mjs" ios
```

只有一台对应平台的设备在运行时自动选中；多台时输入序号。也可以在平台名后写 `--list` 列出的完整设备 ID，例如 `node src/cli.mjs android emulator-5554`。若已经在想用的 Rex 窗格里，直接运行 `node src/cli.mjs ios` 或 `android` 即可。

1. 在 iPhone 的 Rex 打开 Mac mini 上同一个 session/window，切进这个窗格。沿用你已有的 Rex/Ponte 连接，不另开 ADB、VNC 或 Hub 端口。
2. 单指点按和拖动依赖 Rex 客户端把操作转换成终端鼠标事件。键盘可输文字、回车、退格和方向键。首版不模拟双指缩放，不转发音频。
3. **Ctrl+C 或 Ctrl+Q** 退出，恢复终端并关闭本次采集，不关闭设备。切换到另一个 pane 不等于退出；不看时主动退出，省流量和 CPU。

默认每秒最多 10 帧、长边 640 像素。蜂窝网先从以下设置起步，稳定后再加：

```sh
node src/cli.mjs android --fps 4 --max-dimension 480
```

## 数据是怎么走的

| | 画面和输入路径 |
|---|---|
| iOS | 启动一份 **仅绑定 127.0.0.1、随机端口、要求 token** 的本地 Expo Device Hub。由它的 serve-sim 原生 helper 读取模拟器画面；CLI 收 MJPEG、按显示方向和大小转 PNG，通过本地认证 WebSocket 送输入。 |
| Android | 使用 Expo serve-emu 的 **scrcpy** 后端，经本机已授权 ADB 连接 Android Emulator，采集 H.264、回传触控/按键。Mac 上用 FFmpeg 解码输出 PNG。不是模拟器 gRPC，不需要改 gRPC 权限、开网络 ADB 或装一份全局 scrcpy。 |
| 共用 | 用 Kitty graphics protocol 在 Rex pane 内显示 PNG；终端事件转换成该设备的坐标、按键或文字。Rex 负责从 Mac 把这个 pane 带到手机。 |

局域网或手机不直连 Expo Hub。Hub token 不打印到用户终端，临时发现文件位于本次进程的私有目录；正常退出时回收。Android 会部署一个临时采集 helper 到选中的模拟器。既不自动开关模拟器，也不改 Rex 全局配置。两端没有音视频通话、外部中继或云端构建服务。

## 本机条件与排查

- **公共：** Node.js 22+、项目依赖、支持 Kitty 图形的 Rex 交互终端。普通日志、管道和不支持图形协议的终端不能用来验画面；列设备不要求 TTY。若新窗格提示找不到 `node`，将命令里的 `node` 替换为 Mac 上 `command -v node` 的绝对路径。
- **iOS：** 需 Xcode 和已安装的 Simulator Runtime。设备显示 `stopped` 时先自己启动它；没找到时用 `xcrun simctl list devices booted` 对照，确认 Xcode 当前选中的开发目录。采集使用 Expo 的版本相关 helper；Xcode 升级后需重验。
- **Android：** 需 Android SDK 的 platform-tools、Emulator 和 PATH 上的 `ffmpeg`；先用 `adb devices` 检查本机 AVD 处于 `device` 状态。支持常见 SDK 路径或 `ANDROID_HOME`。首次捕获若无缓存会从 scrcpy 官方发布下载固定版本的 server，并校验 SHA-256；仅列设备不会下载。暂不接受实体设备。
- **只有手机没看到画面：** 先在 Mac 的原 Rex pane 验证是否出帧，再检查手机连的是同一会话、客户端是否渲染 Kitty 图片/转发鼠标。移动网络下图像按帧传输，不等同于低码率视频串流，先降 `--fps` 和 `--max-dimension`。

## 验证与边界

`npm test` 运行隔离测试，不要求开启模拟器。覆盖 Hub 生命周期、令牌保护、断连退出、双平台帧/输入与终端处理。

Mac mini 上已实测：CLI 列出双平台设备；独立 Rex 会话连接已启动的 Android Emulator，运行后 Ctrl+C 正常退出；一次性 iOS 27.3 Simulator 通过真实 Hub 捕获到 PNG 帧并发送一次滑动，之后继续出帧，临时设备已清理。**没有人工确认 Rex 客户端的最终像素显示，以上也不是 iPhone 真机端到端测试**。手机的实际画面、点按/拖动、中文输入法及蜂窝网延迟，仍需在真实 Rex iOS 客户端上验收。

依赖接口固定到本仓库的锁文件。参考：[Expo Device Hub](https://github.com/expo/expo-device-hub)、[scrcpy](https://github.com/Genymobile/scrcpy)、[Kitty 图形协议](https://sw.kovidgoyal.net/kitty/graphics-protocol/)、[Rex CLI](https://www.superlogical.com/rex/docs/reference/cli)。
