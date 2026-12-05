# Tavern Audio Speaker

Tavern Audio Speaker 是一款 SillyTavern 语音朗读扩展。它可以为正文旁白和人物分配音色，按原文顺序播放，也可以在段落滚到阅读线时跟读。

## 安装和首次使用

1. 在 SillyTavern 1.19.1 或更高版本打开「扩展 → 安装扩展」，粘贴 `https://github.com/hequanb/tavern-audio-speaker`。
2. 展开「Tavern Audio Speaker → 连接与默认声音」，选择语音 API 或 ComfyUI。语音 API 需要填写地址、模型、默认音色和服务要求的密钥，然后点「保存连接和默认声音」。
3. 在「试听台词」测试一段文本。连接成功后，可以点消息上的「朗读本楼」，也可以从扩展设置打开「剧情朗读」列表。新回复定稿后默认自动朗读，可在「正文朗读与播放」关闭。

语音 API 默认用 `model`、`input`、`voice` 和 `response_format` 请求 WAV。使用不同接口的服务时，可在「自定义语音 API（高级）」保存请求模板。目标服务需要允许来自 SillyTavern 页面的浏览器请求。

## ComfyUI 和角色音色

项目内置三套 [VoxCPM2 工作流](comfyui/workflows)，可在插件内一键配置，也可以上传自己的 API 格式工作流。示例工作流要求服务端安装支持相应节点的 VoxCPM2 扩展和模型。朗读工作流可引用 ComfyUI `input/` 的 `tavern-narrator.wav`、`tavern-male.wav`、`tavern-female.wav`，请使用有权使用的参考录音。也可以在插件的对应音色设置中上传参考录音。

在「角色音色」里可保存角色名、别名、语气和参考录音。多个别名用顿号、中英文逗号分隔，匹配整条发言的署名。支持声音设计的连接可在角色设置里生成样音，试听后点「保存为参考」。旁白、默认男声和默认女声都有独立预设。

## 提取、录音和备份

- 「人物与语气提取」可使用当前 SillyTavern 的文本模型，或连接独立文本 API。文本模型可为原文标记人物和语气，也可缩写旁白并保留台词。关闭提取时，插件按现有署名和旁白朗读。
- 每批文字提取后立即安排后台合成。合成请求按设置的并发数提交，生成后按段保存。播放器按正文顺序或者阅读线取用录音。
- 「游戏录音容量上限」滚动清理旧正文及外部对话录音。角色设定和保存为参考的录音单独存放，可以一起导出和导入 ZIP。
- 「问题反馈与诊断」可导出状态、耗时和错误类别。诊断包排除密钥、服务地址、剧情、角色内容和音频。

需要从其他扩展提交多角色台词时，可使用 [对话朗读接口](docs/dialogue-api.md)。

## 开发

`src/` 保存模块源码。`node build.mjs` 生成 SillyTavern 读取的 `index.js`，`node --test tests/*.test.mjs` 运行随附测试。安装扩展时可直接使用仓库内的入口文件。

作者 bryan · [Aladdin Free Public License v9](LICENSE)
