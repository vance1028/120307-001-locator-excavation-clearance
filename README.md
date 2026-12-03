# 地下管线复探与分层开挖许可

## 现场口径

tracks 的 boot 与 frame 仅对实际采集段有效。frames 给局部里程到统一演练坐标的平移区间。proofs 的 x、depth 均为可能范围，side 表示探到的边界。works 的 span 与 depth 均为闭区间，permits 中 offline 可到 until，returned 有现场凭据 ID。

测区证据既给测量时刻的可能范围，又保留原始坐标帧。active 中 held 仅证明现场仍持有凭据，start 是现场实开工。permit 的 until 为当时现场允许继续使用的截止；后台新限制不能缩短未知终端已经拿到的截止。

## 本地终端

使用 Node.js 24 及 npm，现场资料为合成数据。启动时输出本地端口 port。每个终端可使用单独的 JSON 资料文件。第二个参数可指定本机端口。

    node tools/local-site.mjs inputs.json
    npm test

GET /observations 按 stream 指定资料中顶层数组，cursor 为已读取条数，size 为页长（1 至 100）。响应包含原 records、下一游标 next 与 complete。游标仅反映传输位置，同一游标重复读取不会推进任何设备动作。

POST /receipt 接收含 id、payload 的 JSON，先把收到的对象输出到终端，再以 HTTP 202 回同 id 的 received。该回执仅证明字节已收到，真实现场与业务进度分别由各端资料给出。
