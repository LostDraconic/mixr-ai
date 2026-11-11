# PyInstaller spec for the MIXR AI analysis backend (bundled inside the desktop app).
# Build:  .venv\Scripts\python.exe -m PyInstaller --noconfirm mixr-backend.spec
from PyInstaller.utils.hooks import collect_all, collect_submodules

datas, binaries, hiddenimports = [], [], []
# librosa loads submodules lazily via .pyi stubs; soundfile ships libsndfile; uvicorn picks protocols at runtime
# faster-whisper (lyrics) ships its VAD model as package data; ctranslate2/tokenizers/av carry native libraries
for pkg in ("librosa", "lazy_loader", "soundfile", "_soundfile_data", "audioread", "soxr", "mutagen", "faster_whisper", "ctranslate2", "tokenizers", "av", "onnxruntime", "huggingface_hub"):
    try:
        d, b, h = collect_all(pkg)
        datas += d; binaries += b; hiddenimports += h
    except Exception:
        pass
datas += [("mixr/request_page.html", "mixr")]  # the guests' song-request page
hiddenimports += collect_submodules("uvicorn") + collect_submodules("mixr") + ["multipart", "python_multipart", "sklearn.utils._typedefs"]

a = Analysis(
    ["mixr/server.py"],
    pathex=["."],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    # PyTorch/Demucs are optional (~1 GB). The desktop build uses MIXR's DSP stem separation instead.
    excludes=["torch", "torchaudio", "demucs", "openunmix", "tkinter", "matplotlib", "IPython", "pytest", "PyQt5", "PySide6"],
    noarchive=False,
)
pyz = PYZ(a.pure)
exe = EXE(pyz, a.scripts, [], exclude_binaries=True, name="mixr-backend", console=True, upx=False)
coll = COLLECT(exe, a.binaries, a.datas, strip=False, upx=False, name="mixr-backend")
