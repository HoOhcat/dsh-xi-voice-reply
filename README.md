# dsh-reply-voice

在 DeepSeek Harness 网页中，用茜特菈莉的声音播放助手回复。回复生成时即开始按句合成并依次播放，语音由本机 GPU 生成。

## 环境要求

- Windows x64
- 支持 CUDA 12.6 的 NVIDIA 显卡及驱动
- DeepSeek Harness Web

推理运行环境需要额外安装 Python 3.11、CUDA 版 PyTorch 和相关依赖。

## 安装

1. 从 Release 下载插件包、基础模型包和茜特菈莉声线包。
2. 解压插件包，并将两个模型包解压到插件目录。三个包的内容会合并到同一目录结构。
3. 按 [`skills/dsh-reply-voice/SKILL.md`](skills/dsh-reply-voice/SKILL.md) 配置运行环境并注册插件。
4. 启动或重启 `dsh web`。

## 插件内容

- `lib/`：宿主端和页面端脚本
- `cpu/`：推理代码、GPU 配置及从 Release 模型包解压出的模型资源
- `skills/dsh-reply-voice/SKILL.md`：运行环境安装与检查步骤

便携 Python、CUDA 版 PyTorch 和推理依赖不在插件包内，由安装步骤放入 dsh 数据目录下的 `reply-voice-runtime/`。
模型权重和参考音频不提交到 Git 源码仓库，只作为 Release 附件发布。

## Python 查找顺序

插件按以下顺序选择合成所用的 Python：

1. 插件配置中的 `python`
2. `<dshHome>/reply-voice-runtime/runtime.json` 中的 `python`
3. `<dshHome>/reply-voice-runtime/python/python.exe`

`dshHome` 默认为用户目录下的 `.dsh`；设置 `DSH_HOME` 后改用该环境变量指定的目录。

## 许可证与角色声明

本项目是非官方粉丝同人作品，与 HoYoverse / 米哈游没有任何关联、背书或赞助关系。

《原神》、茜特菈莉及相关角色、名称、形象、美术、世界观和商标等知识产权归 HoYoverse / 米哈游所有。

- 本项目的源代码采用 [MIT License](LICENSE)。MIT 仅适用于本项目作者有权许可的源代码，不适用于角色 IP、角色素材、参考音频、声线训练权重、第三方预训练模型或模型输出。
- GPT-SoVITS 及其他第三方组件遵循各自的许可证。GPT-SoVITS 的许可证见 [`cpu/GPT-SoVITS/LICENSE`](cpu/GPT-SoVITS/LICENSE)。
- 第三方模型及代码的来源、版权和许可证见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)。
- 参考音频、声线权重和其他模型资源的使用、修改及再分发，需要遵守其各自的权利声明、授权范围和适用平台规则；未经明确许可，不应将其视为 MIT 授权资产或用于商业用途。
- 茜特菈莉声线资产不允许第三方未经权利人同意转载，也不允许用于盈利。
