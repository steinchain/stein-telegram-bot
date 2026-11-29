# Sets how the bot presents itself in Telegram: the text people see before
# they press Start, the line on its profile, and its command menu.
#
#   powershell -ExecutionPolicy Bypass -File scripts\brand-telegram.ps1
#
# It asks for the bot token (typed hidden). Run it again after changing the
# texts below. The profile picture and the display name are set in @BotFather:
# /mybots > the bot > Edit Bot > Edit Botpic, or Edit Name.

$ErrorActionPreference = "Stop"

# Shown in an empty chat with the bot, under "What can this bot do?".
$description = @"
I answer questions about Stein Chain, the layer-1 blockchain that is post-quantum from genesis.

Ask me how the chain, the wallet or the explorer work, or to look something up on the devnet: the current block, a transaction, an address. Send /faucet and your address for some devnet STEIN to try the wallet with.

I am an automated assistant and can be wrong. I never message anyone first, and nobody from Stein Chain will ask for your key or passphrase.
"@

# Shown on the bot's profile and when its link is shared. 120 characters at most.
$about = "Automated assistant for Stein Chain. Answers from the published docs and looks things up on the devnet. steinchain.com"

$commands = @(
    @{ command = "ask"; description = "Ask a question about Stein Chain" },
    @{ command = "faucet"; description = "Get devnet STEIN: /faucet <your address>" },
    @{ command = "agent"; description = "Talk to Teller, the demo agent that reads the devnet" },
    @{ command = "scholar"; description = "Talk to Scholar, the demo agent that reads the code" },
    @{ command = "help"; description = "What this bot does" }
)

$secure = Read-Host -AsSecureString "Bot token from @BotFather (/mybots > your bot > API Token)"
$pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try { $token = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer) }
finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) }
$token = $token.Trim()
if ($token -notmatch '^\d+:[A-Za-z0-9_-]{30,}$') {
    Write-Host "That does not look like a bot token (digits, a colon, then letters). Nothing was changed."
    exit 1
}

function Set-BotText([string]$method, [hashtable]$body, [string]$what) {
    try {
        $json = [Text.Encoding]::UTF8.GetBytes(($body | ConvertTo-Json -Depth 5 -Compress))
        $result = Invoke-RestMethod -Method Post -Uri "https://api.telegram.org/bot$token/$method" `
            -ContentType "application/json; charset=utf-8" -Body $json
        if ($result.ok) { Write-Host "Set: $what" } else { Write-Host "Not set: $what ($($result.description))" }
    }
    catch {
        # The address holds the token: say what failed without repeating it.
        Write-Host "Not set: $what (Telegram refused the request)"
    }
}

Set-BotText "setMyDescription" @{ description = $description } "the text shown before Start"
Set-BotText "setMyShortDescription" @{ short_description = $about } "the profile line"
Set-BotText "setMyCommands" @{ commands = $commands } "the command menu"
Write-Host "Done. The picture and the display name are set in @BotFather."
