---
name: dsh-reply-voice
description: 在 Windows 上为 dsh-reply-voice 配置独立的 Python 3.11 和 CUDA 推理环境，并完成 DeepSeek Harness 插件安装。
---

# 配置 dsh-reply-voice

用于安装或修复本插件。安装前应从 Release 取得插件包、基础模型包和茜特菈莉声线包，不要从其他来源重新下载同名模型，也不要安装整套 GPT-SoVITS。

## 确定路径

- `dshHome`：设置了 `DSH_HOME` 时取其值，否则取 `%USERPROFILE%\.dsh`
- `runtimeDir`：`<dshHome>\reply-voice-runtime`
- 插件目录：解压后包含 `package.json`、`lib\` 和 `cpu\` 的目录

下文的 `$py` 均指 `runtimeDir\python\python.exe`。安装使用 Python 3.11，不要使用系统中的 Python 3.8。

## 安装步骤

1. 确认插件包完整。至少应存在以下文件：
   - `cpu\GPT-SoVITS\GPT_weights_v2\citlali-e15.ckpt`
   - `cpu\GPT-SoVITS\SoVITS_weights_v2\citlali_e20_s480.pth`
   - `cpu\reference\citlali.wav`
   - `cpu\cpu_synth.py` 和 `cpu\tts_infer_citlali_gpu.yaml`

   缺少任一文件时停止安装，并说明拿到的不是完整插件包。

2. 将 Windows 64 位便携版 Python 3.11 解压到 `runtimeDir\python\`，确认 `$py --version` 显示 3.11。
3. 确保 `$py` 已安装 pip，并用它安装 CUDA 12.6 对应的 PyTorch 和 torchaudio：

   ```powershell
   & $py -m pip install torch torchaudio --index-url https://download.pytorch.org/whl/cu126
   ```

4. 用同一套 Python 安装推理依赖：

   ```powershell
   & $py -m pip install transformers librosa numpy soundfile onnxruntime pypinyin jieba jieba_fast cn2an split-lang fast_langdetect pytorch-lightning peft ffmpeg-python tqdm PyYAML g2p_en nltk wordsegment inflect
   ```

5. 将 NLTK 数据下载到 `runtimeDir\nltk_data`，至少包含：

   ```powershell
   & $py -m nltk.downloader -d "$runtimeDir\nltk_data" averaged_perceptron_tagger averaged_perceptron_tagger_eng cmudict punkt
   ```

6. 创建 `runtimeDir\runtime.json`，写入上述 Python 的绝对路径。Windows 路径中的反斜杠需要按 JSON 规则转义：

   ```json
   {"python": "C:\\Users\\<user>\\.dsh\\reply-voice-runtime\\python\\python.exe"}
   ```

7. 在 dsh 的 Web 配置中注册解压后的本地插件目录。注册时直接使用该目录，不要从源码仓库重新拉取插件。
8. 将本文件复制到 `<dshHome>\skills\dsh-reply-voice\SKILL.md`。
9. 启动或重启 `dsh web`。

## 验收

- 插件启动日志中的 Python 路径应指向 `runtimeDir`。
- 合成进程就绪日志应显示 `device=cuda` 和 `half=True`。
- 在 dsh 页面发送一条消息，确认助手的新回复可以正常播放。
- 若设备为 CPU、半精度未开启，或播放失败，返回对应日志排查，不要将安装标记为完成。
