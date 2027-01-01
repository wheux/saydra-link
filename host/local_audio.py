"""Create a Saydra lesson from a local English recording."""
from pathlib import Path
from tempfile import TemporaryDirectory

from .audio_extractor import convert_audio_to_m4a, create_material_folder
from .config import TMP_DIR, ensure_app_dirs, load_config, validate_d_drive_dir
from .subtitle_engine import generate_english_srt
from .translate_srt import translate


def prepare_local_audio(source: Path, output: Path, key: str) -> Path:
    ensure_app_dirs()
    cfg = load_config()
    folder = create_material_folder(validate_d_drive_dir(str(output)), source.stem)
    audio = folder / f"{folder.name}.m4a"
    english = audio.with_suffix(".srt")
    try:
        stats = convert_audio_to_m4a(source, audio, cfg=cfg)
        with TemporaryDirectory(dir=TMP_DIR) as tmp:
            generate_english_srt(audio_path=audio, audio_duration=stats["duration"],
                                 dest_srt_path=english, work_tmp_dir=Path(tmp), cfg=cfg)
        return translate(english, key)
    except Exception as error:
        if not any(folder.iterdir()):
            folder.rmdir()
            raise ValueError("无法读取或转换这份本地音频。") from error
        if english.is_file():
            raise ValueError(f"翻译失败，音频和英文字幕已保留在 {folder}。") from error
        raise ValueError(f"英文转录失败，音频已保留在 {folder}。") from error
