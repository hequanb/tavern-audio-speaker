# 多角色对话朗读接口

在插件中启用「外部多角色对话」。等待一轮发言定稿后，按实际发言顺序一次提交。台词无需写回聊天记录。

以下示例适用于同一个 SillyTavern 页面中的扩展。`meeting-client.js` 可以从插件设置中的「游戏或脚本如何主动调用」下载，也可以直接使用源码模块 `src/meeting-client.js` 与它的同目录依赖。

```js
import { openMeetingTTS } from './meeting-client.js';

const speech = openMeetingTTS(window);
speech.submitRound('example-round-1', [
    { speaker: '队长', speakerId: 'leader', text: '从北门走。', language: 'zh-CN', tone: '轻声' },
    { speaker: 'UNKNOWN|男声', text: '我知道近路。' },
], { processing: 'provided' });
```

- 有结构化配音数据时显式传 `provided`，插件直接采用提交的署名、语言和语气。没固定身份的角色可以用 `UNKNOWN|男声`、`UNKNOWN|女声` 或 `UNKNOWN`。
- 一个发言内需要分次合成时，可传 `tts.segments` 数组，每项包含 `text` 和可选的 `instructions`。各段沿用同一角色，并按数组顺序朗读。发言锚点仍是这一条。
- `extract` 是默认处理方式。插件使用自身配置的文本 API 为整轮提取配音信息。可另传 `profiles`，按 `speakerId` 或唯一 `speaker` 关联档案。`currentThought` 可传当场已有的内心活动，供判断语气。
- `wholeRound: true` 使用已配置的多人工作流生成一条音轨。逐句跟读用 `autoplay: false`，在对应时机调用 `speech.readAnchor(roundId, index)`。`index` 从 0 开始。
- 重开后续读可传同一 `archiveId` 与 `resume: true`。重新生成的一轮请使用新的 `roundId`。
- 对话界面关闭时调用 `speech.close()`。
