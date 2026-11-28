# Connects the deployed Worker to Telegram, in one step:
#
#   1. asks for the bot token from @BotFather (typed hidden, never shown);
#   2. makes up a new webhook secret;
#   3. stores that secret on the Worker (TELEGRAM_WEBHOOK_SECRET);
#   4. tells Telegram the Worker's address and the same secret.
#
# Run it from the repository folder:
#
#   powershell -ExecutionPolicy Bypass -File scripts\connect-telegram.ps1
#
# Neither value is printed or written to a file.

param(
    [string]$WorkerUrl = "https://stein-telegram-bot.nick-598.workers.dev"
)

$ErrorActionPreference = "Stop"
Set-Location (Split-Path -Parent $PSScriptRoot)

$secure = Read-Host -AsSecureString "Bot token from @BotFather (/mybots > your bot > API Token)"
$pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try { $token = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer) }
finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) }
$token = $token.Trim()
if ($token -notmatch '^\d+:[A-Za-z0-9_-]{30,}$') {
    Write-Host "That does not look like a bot token (digits, a colon, then letters). Nothing was changed."
    exit 1
}

# 48 letters and digits from the system's cryptographic generator.
$alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"
$bytes = New-Object byte[] 48
$generator = [Security.Cryptography.RandomNumberGenerator]::Create()
$generator.GetBytes($bytes)
$generator.Dispose()
$webhookSecret = -join ($bytes | ForEach-Object { $alphabet[$_ % $alphabet.Length] })

Write-Host "Storing the webhook secret on the Worker..."
$webhookSecret | npx wrangler secret put TELEGRAM_WEBHOOK_SECRET | Out-Null
if ($LASTEXITCODE -ne 0) {
    Write-Host "wrangler could not store the secret. Telegram was not changed."
    exit 1
}

Write-Host "Telling Telegram where the bot lives..."
try {
    $result = Invoke-RestMethod -Method Post -Uri "https://api.telegram.org/bot$token/setWebhook" -Body @{
        url             = "$WorkerUrl/telegram"
        secret_token    = $webhookSecret
        allowed_updates = '["message"]'
    }
}
catch {
    # The address holds the token: say what failed without repeating it.
    Write-Host "Telegram refused the request. Check the token and try again."
    exit 1
}
if (-not $result.ok) {
    Write-Host "Telegram answered, but did not accept the webhook: $($result.description)"
    exit 1
}
Write-Host "Done: $($result.description). Message the bot in Telegram to try it."
