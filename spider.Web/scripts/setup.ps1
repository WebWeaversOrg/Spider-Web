$ErrorActionPreference = "Stop"

Write-Host "🕸  spider.Web — Setup (Windows/PowerShell)" -ForegroundColor Cyan
Write-Host ""

Set-Location (Split-Path -Parent $MyInvocation.MyCommand.Path)
Set-Location ".."

if (-not (Test-Path ".venv")) {
  python -m venv .venv
  Write-Host "✓ Created .venv" -ForegroundColor Green
} else {
  Write-Host "✓ .venv already exists" -ForegroundColor DarkGray
}

& ".\.venv\Scripts\Activate.ps1"

python -m pip install --upgrade pip | Out-Null
python -m pip install -e .
Write-Host "✓ Python dependencies installed" -ForegroundColor Green

if (-not (Test-Path ".env")) {
  Copy-Item ".env.example" ".env"
  Write-Host "✓ Created .env from template" -ForegroundColor Green
} else {
  Write-Host "✓ .env already exists" -ForegroundColor DarkGray
}

Write-Host ""
Write-Host "Checking Ollama..." -ForegroundColor DarkGray
hub deps --install

Write-Host ""
Write-Host "Setup complete." -ForegroundColor Cyan
Write-Host "Run: hub" -ForegroundColor White

