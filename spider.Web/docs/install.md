# Install (Fresh Machine)

## Linux / macOS

```bash
cd spider.Web
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -U pip
python -m pip install -e .
cp .env.example .env

# install/start Ollama (prompts; may require sudo on Linux)
hub deps --install

# start server + open browser
hub
```

API-only:

```bash
hub serve
```

## Windows (PowerShell)

Recommended: WSL2 (so `bash scripts/setup.sh` works).

Native Windows:

```powershell
cd spider.Web
py -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install -U pip
python -m pip install -e .
copy .env.example .env

# installs Ollama via winget when available
hub deps --install

spiders serve
```

Or run the script:

```powershell
.\scripts\setup.ps1
```

