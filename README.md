# 同济大学「个人选课」第三轮抢课脚本

直连接口，不走页面点击、不走页面排队动画。第三轮（容量先到先得）与退课容量集中释放窗口都适用。

## 1. 它做了什么

- 用你浏览器里的会话（`X-Token` = `localStorage.sessionid`）和前端同一套 AES/MD5 加密参数
  （`sessiondata.aesKey / aesIv`）在本地现算 `ciphertext + checkCode`，直接 POST
  `/api/electionservice/student/elect`。
- 页面上的「排队」只是前端在轮询 `student/{roundId}/electRes`，没有服务端排队令牌，
  所以脚本不调用 `getData/loading`，直接调用 `elect`，省掉整段排队等待。
- 每轮先查 `getTeachClass4Limit` 看容量，第三轮只要目标教学班有空余就立刻提交。
- 时间窗逻辑（北京时间）：
  - 开抢瞬间：`09:00:00` 前 15 秒开始循环；
  - 每日 `12:15–12:45`、`18:00–18:30`：高峰模式，每 ~0.6s 连点一次；
  - 最后一天（12-30）`15:30–15:50`：同样高峰模式；
  - 退课容量不一定卡点释放，所以高峰默认**提前 5 分钟**进入（12:10 / 17:55 / 15:25 起），
    由 `timing.peakEarlySec`（默认 300 秒）控制；
  - 其它时段：每 ~4s 查一次容量，有空余才提交（退课释放只在上述窗口生效）。
- 提交后用 `getDataBk` 轮询 `selectedCourses` 确认是否真选上（成功才退出）。
- **永久性失败即停**：`failedReasons` 或 `elect` 返回里出现「时间冲突 / 冲突课程 / 已选 / 重复 /
  学分 / 限选 / 不允许 / 不在范围 / 已修 / 无资格 / 未缴」等字样时，该目标标记为 blocked，
  立即停止对它的所有提交（不再连点），日志写明原因；其它目标不受影响。
  「容量已满 / 系统繁忙 / 尚未开始选课」属于临时性，继续重试。
  脚本不退课（`withdrawClassList` 恒为 `[]`）。

## 2. 准备（约 2 分钟）

1. Chrome 登录 `https://1.tongji.edu.cn`，打开过一次「个人选课」页面。
2. 在该页面按 F12 → Console → 运行 `node grab.js capture` 打印的那段代码。
   （也可以直接执行 `node grab.js capture`，输出一段 JS，粘进控制台。）
3. 把输出的四个值填进 `config.json`：`token`、`aesKey`、`aesIv`、`studentId`。
4. 填 `targets`（示例）：

```json
{
  "token": "xxxxxxx",
  "aesKey": "xxxxxxxxxxxxxxxx",
  "aesIv": "xxxxxxxxxxxxxxxx",
  "studentId": "你的学号",
  "projectId": 1,
  "roundId": "",
  "roundTurn": 3,
  "roundName": "",
  "expectedBegin": "2026-12-28 09:00:00",
  "targets": [
    { "courseCode": "DPE1102", "teachClassCode": "DPE1102E9" },
    { "courseCode": "PSE1218", "teachClassCode": "PSE121806" }
  ],
  "timing": { "peakIntervalMs": 600, "normalIntervalMs": 4000, "leadMs": 15000, "peakEarlySec": 300 }
}
```

- **轮次选择（第二/三轮的差异都在这里，无需改凭据）**：`roundId`、`roundTurn`、`roundName` 三者优先级依次
  为 `roundId` > `roundTurn` > `roundName`，全留空则自动取当前/下一轮。
  - 默认 `"roundTurn": 3`：只认 `turn=3` 的轮次，第二轮还在列表里时不会被误抢。
  - `getRounds` 只返回**当前开放**的轮次，第三轮要到 09:00 才出现在列表里；脚本在
    `expectedBegin` 前后 2 分钟把探测间隔从 10 秒降到 400ms，避免晚 10 秒才发现轮次。
  - 第三轮的 `roundId`/`calendarId`/`beginTime` 与第二轮不同，脚本每次都从接口现取并打印核对。
  - 凭据（`token` / `aesKey` / `aesIv`）和加密格式在两轮之间一致：前端就是 `sessiondata` 里的
    `aesKey`/`aesIv` + 当前 `roundId`，没有轮次专属密钥。
- **课程代码会自动换算**（实测坑）：`getTeachClass4Limit` 的 `courseCode` 参数必须是**内部课程码**
  （如 PSE1218 = `50002810090`、体育(2) = `320002`），传 `PSE1218` 这种显示码会返回空数组。
  脚本先从 `getDataBk` 的 `planCourses/publicCourses/...` 里建 `newCourseCode → courseCode` 映射，
  target 里写显示码或内部码都行；也可以只写 `courseName`（模糊匹配）让脚本自己找。
- **不能带 `isPractical=1`**：那是实践课组件的参数，带上会返回空列表；不带才对。
- 目标教学班的指定方式，任选其一或组合：
  - `teachClassId`：教学班主键（最精确，来自 `getTeachClass4Limit` 返回的 `teachClassId`）；
  - `teachClassCode`：班号，写渲染出来的 `PSE121806` 这种，或 `teachClassCode` 内码 / `01班`；
  - `teacher`：教师名包含匹配（返回里的 `teacherNameAndCode` / `teacherName`）。
- 三个都没写：自动取该课程第一个有空余的教学班。
- 同一门课可以写多条目标（例如体育(2) 的 151 班和 159 班各写一条，用 `teachClassId` 区分），
  每条目标各自独立轮询容量、独立提交，互不影响。
- `after`：可选，值为另一个目标的 `courseCode`，表示本目标要等那个目标选上（或永久失败）后才开始提交，例如
  `{ "courseCode": "CMA1115", ..., "after": "PSE1218" }` 就是先抢大学物理、抢到后再抢中国近现代史纲要。

## 3. 用法

```bash
node grab.js status    # 只看轮次 / 目标容量，不提交（第三轮未开放时会提示"目标轮次尚未开放"）
node grab.js once      # 每个目标只提交一次，打印服务器真实结果后退出（用来验证链路）
node grab.js run       # 正式：等到 09:00 自动开抢，并在退课释放窗口连点
```

**已实测（2026-12-25 00:2x，第二轮开放期）**：
- `getTeachClass4Limit` 用内部课程码 + 不带 `isPractical` 返回完整教学班；
- 走完整加密链路的 `elect` 被服务器接受：返回 `{code:200,data:{status:"Processing"}}`，随后
  `student/{roundId}/electRes` 变 `Ready`，`successCourses` 里是本教学班 id；
- 失败原因在 `failedReasons`，键是「班号+课名」（如 `"PSE121806大学物理A1(Ⅱ)"`），值是中文原因
  （实测出现过 `教学班时间冲突,冲突课程有:CMS122217高等数学B(Ⅱ)` 这类）。脚本已按自己的班号/课名过滤，
  多目标同时跑不会串结果；
- `electRes` 是全轮次共享的结果，不区分谁提交的，所以成功判定用 `successCourses` 含本班 id + 课表复核。

- Windows 双击 `启动抢课.cmd` 等同 `node grab.js run`，并会自动打开图形化控制台 `http://127.0.0.1:8765/`
  （也可手动在浏览器打开）。控制台每 0.7 秒自动刷新：顶部是当前阶段/轮次/已选上计数，
  中间是每个目标的容量、空余、提交次数、状态和最近一次服务器返回，下方是已选课程和实时日志。
  端口可用 config.json 的 `uiPort` 改（默认 8765）；控制台只监听 127.0.0.1，不对外网开放。
- 想提前验证整条链路：先 `node grab.js status`，看到目标教学班容量和 `空余=` 就说明会话、加密、
  轮次、日历都对；再 `node grab.js once` 看是否返回 `elect 已提交`。
- **会话自动续期**：`run` 启动时、等待开抢期间每 5 分钟、以及任何一次 401/会话失效后，脚本会调用
  `extract.py` 直接从 Edge 默认配置的 Local Storage 里重新读 `sessionid / aesKey / aesIv / uid`，
  校验通过就热替换（不用重启）。所以只要 Edge 里那个 1.tongji.edu.cn 标签页保持登录态，
  就不需要手动重新 `capture`。Edge 被关掉/退出登录时自动刷新会失败，脚本会提示并按 30s 重试。
- 日志同时写 `grab.log`。
- 想现在就验证链路：临时把 `"roundTurn"` 改成 `2`（第二轮还在开放期），跑 `status`；验证完改回 `3`。
  服务器偶发 `系统繁忙，请稍后再试` 是限流，脚本会记日志并自动继续，稍等即可。
- 高峰窗口内不再每次先查容量，而是用已解析的教学班直接连点 `elect`，每 15 秒才刷新一次容量，
  请求数约为每目标 1.7 次/秒；`peakIntervalMs` 不要调到 300 以下。

## 4. 关于「选课须知」和「选课申请」

- 选课须知：**已自动化，浏览器里不用点**。前端逻辑是三步：
  1. `GET /api/electionservice/elecCommitment/getCommitmentSetting/{calendarId}` → `isOpen=0` 本轮免责；
  2. `GET /api/electionservice/elecCommitment/getCommitmentStudent/{calendarId}/{studentId}` → `isEdit=1` 已签，
     页面只弹一个纯前端的「确定」框；`isEdit=0` 才要你照着抄须知文本；
  3. 抄写、逐 10 字比对、禁空格都是浏览器本地校验，最后只是把
     `{calendarId, studentId, isEdit:1}` POST 到
     `/api/electionservice/elecCommitment/saveCommitmentStudent`，服务端并不校验你抄的文本。
  脚本在 `status`/`run` 里自动做这三步：已签就跳过，没签就直接 POST 签上（实测 calendarId=123 时 POST 返回
  200，记录的 `updateAt` 从 null 变为 2026-12-25 00:29:30，服务端接受这种写法）。所以第三轮即使换了
  `calendarId` 也会自动重签，不用开浏览器。
- 选课申请（英语/体育等）：第三轮页面上的「选课申请」走另一个接口，不在本脚本范围；
  脚本抢的是「个人选课」里的容量名额。

## 5. 参数与风控

- `peakIntervalMs`：高峰窗口每个目标的循环间隔（含容量查询 + 提交），默认 600ms。
- `normalIntervalMs`：非窗口期查询间隔，默认 4000ms。
- `leadMs`：开抢前多久进入循环，默认 15000ms。
- `peakEarlySec`：退课释放窗口提前多少秒进入高峰模式，默认 300（即 12:10 起）。
- 所有间隔自动加 ±25% 抖动，避免请求过于整齐。
- 建议并发目标 ≤ 3–4 门，太高没有额外收益，反而容易触发账号限流。
