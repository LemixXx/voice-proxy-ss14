# Local TTS assets — sources and licences

Installed locally by `scripts/setup-tts.ps1` (Windows) / `scripts/setup-tts.sh` (Linux).
The binary and voice models are excluded from git (see `../.gitignore`); this note stays.

- **Piper** binary (Windows amd64, release `2023.11.14-2`):
  https://github.com/rhasspy/piper/releases/tag/2023.11.14-2
  Piper is MIT-licensed (see the `LICENSE` file in that repository). The archive also
  contains ONNX Runtime and espeak-ng-data under their own licences (in the release).
- **Russian voice model** `ru_RU-irina-medium.onnx` (+ `.onnx.json`, 22050 Hz, female):
  downloaded from the `rhasspy/piper-voices` dataset on Hugging Face —
  https://huggingface.co/rhasspy/piper-voices (path `ru/ru_RU/irina/medium/`).
  Voice licences in that dataset are voice-specific; see the dataset card / voice page
  in the source repository before redistributing the model.
  Alternatives in the same dataset: `ruslan`, `dmitri` (male), qualities `low`/`medium`.
