# BookmarkSync 隐私政策 / Privacy Policy

2026-12-30 · Chrome 1.0.2 (Mac 本机版 / local only), BookmarkSync 1.2.0 / 1.3.0 / 1.3.1, [官网 / Website](https://bookmarksync.vvanlab.com/) · [English](#english)

## 中文

### 本机使用与跨设备同步

在 Mac 上仅使用本机同步，无需账号。Chrome 扩展通过原生消息与同机的 BookmarkSync 应用交换书签、浏览器类型和版本、随机生成的浏览器配置标识、同步设置与操作结果。这些本机操作不会把书签传到 BookmarkSync 云端。1.0.2 版扩展仅支持本机模式。iCloud、浏览器内置同步和系统备份受你各自的设置控制。

1.2.0、1.3.0 和 1.3.1 的云端同步默认关闭。Windows 可使用扩展直连。在 Mac 上，你可以让配套应用协调 Safari 和已连接的浏览器，也可以断开 Mac 后台，让当前 Chrome 配置独立连接云端。本机和云端功能可以分别开关。

### 书签内容和恢复密钥

为比较、预览和应用更改，扩展读取书签树，处理书签栏和其他书签中的标题、网址、文件夹、顺序和同步标识。Mac 应用处理 Safari 的对应范围。商店中的网络记录和网站内容类别涵盖已保存的网址、标题和链接。我们不读取浏览历史、访问时间、网页正文、浏览器保存的密码或个人邮件，也不跟踪鼠标、按键或浏览行为。

网页注册只创建账号。在首台客户端生成并另存恢复密钥后，客户端建立加密的空库。首次合并需先预览并确认。后续同步书签时，客户端使用 AES-256-GCM 在设备上加密后再上传。服务器保存账号所对应的最新加密快照、版本和大小。恢复密钥不会上传给服务端。只有持有密钥的设备能解密书签，管理员无法代为恢复。重设密码也无法找回密钥。

### 账号、订阅与连接信息

注册、登录、管理账号和同步时，客户端或官网通过 HTTPS 与 bookmarksync.vvanlab.com 通信。服务器为验证身份处理用户名、密码、邮箱、验证码、设备类型和会话凭证。数据库保存密码的加盐 scrypt 验证值和会话令牌摘要。网站使用必要的 HttpOnly 登录 Cookie，并在本地保存深浅色偏好。普通网页会话最长 7 天，管理会话 1 小时，客户端令牌 30 天。

服务记录套餐、试用或订阅期限、兑换或邀请状态、密文用量、登录和同步时间及必要的审计信息，用于校验权限、限制容量和防止滥用。当前不处理银行卡或在线付款。服务器和网络代理会接触 IP 地址、请求时间、频率和流量大小，可能保留连接日志。商店的「位置」指连接所需的 IP 地址，不涉及 GPS 定位。

### 设备存储与 Chrome 权限

bookmarks 用于读取书签、监听更改并执行合并。nativeMessaging 用于与 Mac 配套应用通信。storage 用于在当前配置中保存标识、选项、预览及直连模式最近一次写入前的备份。alarms 支持本机组件重连。1.2.0 用它定时检查云端，1.3.0 起仅为未完成的同步和故障恢复安排一次性唤醒。直连登录时申请的可选站点权限仅限 https://bookmarksync.vvanlab.com/*。扩展不向网页注入脚本，不加载远程可执行代码。

完成首次合并后，1.3.0 和 1.3.1 的 Mac 后台可通过独立的加密连接接收 Safari 更新，无应用层心跳。1.3.0 的扩展同步页打开时也可使用这一连接。服务器按设备会话记录接收端，发送当前版本号和变化提示。关闭云同步会断开连接。待发提示在交付后移除，超过 15 分钟即失效。设备仍需单独登录验证才能获取加密书签。

1.3.1 直连模式下，Chrome 或 Edge 在完成首次合并后通过后台 WebSocket 连接本站，关闭同步页后仍可接收更新。扩展经 HTTPS 申请一张一次性短效连接票据。本站发送版本号和变化提示，空闲时约每 20 秒发一个保活字符。提示不含书签、账号名、登录令牌或恢复密钥。连接会产生时间、IP 地址和流量等网络信息。扩展无需系统通知权限，不使用 Google 或其他第三方推送服务。关闭云同步或退出账号后断开连接。

直连模式在 IndexedDB 中保存不可导出的加密密钥、会话和同步基线。Mac 用系统钥匙串保存密钥和令牌，在 ~/Library/Application Support/BookmarkSync/ 保存设置、映射、同步基线和 Safari 备份，在 ~/Library/Logs/BookmarkSync/ 保存运行日志。Safari 备份默认保留 30 天且至少 10 份，日志默认保留 30 天，可在高级设置中调整。设备上的书签、基线和备份可能包含明文，请保护设备和导出的文件。

### 服务提供商与有限使用

我们使用阿里云托管服务运行官网和同步服务器，使用阿里云邮件推送发送注册、邮箱绑定或密码重置所需的验证码。邮件服务会处理收件地址和验证码，验证码 15 分钟内有效。我们仅在提供相应功能、维护安全或依法必须时，按需要提供相应数据。授权人员仅在用户明确同意查看特定数据、处理安全事件、履行法定义务或内部使用匿名汇总数据等允许的情况下查阅相关信息。

BookmarkSync 对用户数据的使用和转移遵守 Chrome 应用商店用户数据政策，包括「有限使用」要求。数据仅用于书签同步及其必要的账号、验证邮件、订阅与安全运维。我们不出售数据，不向无关第三方提供数据，也不将数据用于广告、信用评估或贷款。扩展没有广告、第三方分析 SDK 或遥测。

### 暂停、退出与注销

关闭云端开关将暂停同步并保留账号和数据。试用或订阅到期后，云同步暂停，账号和云端密文保留。本机同步不受影响。退出直连账号会清除本机的云端会话、密钥、基线及内置写入前备份，并尝试撤销服务器会话。离线退出时，服务器会话可能保留到被撤销或过期。退出账号和卸载客户端均不会自动注销账号。

你可以在用户中心管理邮箱、密码和登录会话，或注销账号以删除在线账号、会话、订阅和当前加密快照。运维备份与必要的审计记录独立保留。注销不会远程清除各设备上的书签或已导出的文件。需要清理本机数据时请分别移除扩展、卸载 Mac 配套应用并妥善处理自己的备份。

### 联系与更新

有隐私问题请通过下方开发者邮箱联系。请勿发送密码、验证码、会话令牌、恢复密钥或私人书签。政策发生变化时会更新本页和版本日期。

[开发者邮箱](mailto:sn_gameking@sina.com) · [账号安全与注销](https://bookmarksync.vvanlab.com/dashboard#security) · [Chrome 应用商店有限使用政策](https://developer.chrome.com/docs/webstore/program-policies/limited-use)

## English

### Local and cross-device sync

Local Mac sync requires no account. The extension uses native messaging to exchange bookmarks, the browser type and version, a random browser profile identifier, sync settings and operation results with the BookmarkSync application on the same Mac. Local sync does not send bookmarks to BookmarkSync’s servers. Extension version 1.0.2 only supports local operation. Browser sync, iCloud and device backups follow their own settings.

Cloud sync is off by default in 1.2.0, 1.3.0 and 1.3.1. On Windows the extension connects directly. On Mac the companion app can coordinate Safari and linked browsers, or you can disconnect it and use the current Chrome profile independently. Local and cloud sync have separate controls.

### Bookmarks and recovery key

To preview and apply changes, the extension reads the bookmark tree and processes titles, URLs, folders, order and sync identifiers in the bookmarks bar and Other bookmarks. The Mac app handles the corresponding Safari locations. The Web history and Website content disclosures cover the URLs, titles and links you saved. We do not read browsing history, visit times, page contents, browser passwords or personal email. We do not track keystrokes, mouse movements or browsing behavior.

Website registration creates only an account. After you generate and save your recovery key on the first client, it initializes an encrypted empty vault. Preview and confirm the first merge before syncing. Your device encrypts bookmark data with AES-256-GCM before upload. The service stores the latest encrypted snapshot, revision and size for your account. Your recovery key is never uploaded. Only devices with the key can decrypt bookmarks. Neither administrators nor a password reset can recover it.

### Account, subscription and connections

The website and clients use HTTPS at bookmarksync.vvanlab.com for registration, sign-in, account management and sync. The service processes your username, password, email, verification codes, device type and session credentials to authenticate you. It stores salted scrypt password verifiers and session token digests. The website uses necessary HttpOnly sign-in cookies and stores your theme preference locally. Website sessions last up to seven days, administrator sessions one hour and device tokens 30 days.

The service records plans, trial or subscription dates, redemption or invitation status, encrypted storage usage, sign-in and sync times and necessary audit events to manage access, enforce quotas and prevent abuse. It currently handles no payment cards or online payments. Servers and network proxies see IP addresses, request times, frequency and transfer size and may keep connection logs. The Location disclosure refers to IP addresses. We do not use GPS.

### Device storage and Chrome permissions

The bookmarks permission reads bookmarks, detects changes and applies merges. nativeMessaging connects to the Mac application. The storage permission keeps profile identifiers, settings, preview data and the latest pre-write backup for direct sync. The alarms permission supports local reconnects. Version 1.2.0 schedules periodic cloud checks. Starting with 1.3.0, one-time alarms handle pending changes and recovery. Direct sign-in requests optional host access only to https://bookmarksync.vvanlab.com/*. The extension does not inject scripts into websites or load remote executable code.

After the initial merge, the Mac agent in versions 1.3.0 and 1.3.1 can receive Safari updates over a separate encrypted connection without application heartbeats. An open extension sync page in version 1.3.0 can also use this channel. The service ties the receiver to a device session and sends revision numbers when the connection opens or a change occurs. Pausing cloud sync closes the connection. Queued hints are removed on delivery and expire after 15 minutes. Fetching encrypted bookmarks still requires separate authentication.

After the first merge in direct mode, version 1.3.1 of the Chrome or Edge extension connects to BookmarkSync over a background WebSocket. Updates can arrive with the sync tab closed. The extension requests a short-lived, single-use connection ticket over HTTPS. The server sends revision numbers, change hints and, during idle periods, a keepalive character about every 20 seconds. Hints contain no bookmarks, usernames, sign-in tokens or recovery keys. Connections generate network information such as timing, IP address and traffic volume. The extension uses neither system notification permissions nor Google or other third-party push services. Pausing cloud sync or signing out closes the connection.

Direct sync uses IndexedDB for a non-exportable encryption key, session and sync baseline. The Mac app uses Keychain for keys and tokens, ~/Library/Application Support/BookmarkSync/ for settings, mappings, baselines and Safari backups, and ~/Library/Logs/BookmarkSync/ for logs. By default it retains backups for 30 days with at least ten copies and logs for 30 days. You can adjust retention in Advanced settings. Local bookmarks, baselines and backups may contain plaintext. Protect your devices and exported files.

### Service providers and Limited Use

Alibaba Cloud hosts the website and sync service. Alibaba Cloud Direct Mail handles recipients and one-time codes for registration, email verification and password resets. Codes are valid for 15 minutes. We share data only as needed to provide these features, protect security or meet legal obligations. Human access is restricted to cases allowed by policy, such as your explicit consent to review specific data, security investigations, legal obligations or internal use of aggregated and anonymized data.

BookmarkSync’s use and transfer of user data comply with the Chrome Web Store User Data Policy, including the Limited Use requirements. We use data only for bookmark sync and the necessary account, verification email, subscription and security operations. We never sell data, share it with unrelated third parties, or use it for advertising, creditworthiness assessments or lending. The extension contains no ads, third-party analytics SDKs or telemetry.

### Pause, sign out and delete

Turning off cloud sync pauses it while retaining your account and data. Trial or subscription expiry pauses cloud sync and leaves the account and ciphertext in place. Local sync continues. Signing out in direct mode clears the local cloud session, key, baseline and built-in pre-write backup and attempts to revoke the server session. If offline, the server session can remain valid until revoked or expired. Signing out or uninstalling does not delete your account.

In the account center you can manage your email, password and sessions or delete the online account, sessions, subscription and current encrypted snapshot. Operational backups and necessary audit records are retained separately. Deleting your account does not erase bookmarks on devices or exported files. Remove the extension, uninstall the Mac app and manage your own backups separately.

### Contact and changes

For privacy questions, use the developer email below. Never send passwords, verification codes, session tokens, recovery keys or private bookmarks. We will update the policy and version date here when our practices change.

[Email the developer](mailto:sn_gameking@sina.com) · [Account settings and deletion](https://bookmarksync.vvanlab.com/dashboard#security) · [Chrome Web Store Limited Use policy](https://developer.chrome.com/docs/webstore/program-policies/limited-use)

[帮助 / Help](https://bookmarksync.vvanlab.com/help) · [政策变更记录 / Policy history](https://github.com/davie-01/Safari2Chrome-BookmarkSync/commits/main/PRIVACY.md)
