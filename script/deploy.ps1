# Prompts for a deployer key when .env does not provide one, then deploys Clearance.
# Lasna reactive contract first, Base Sepolia auction second, then one subscription.

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
$env:Path = "$env:USERPROFILE\.foundry\bin;" + $env:Path

function Import-DotEnv([string]$path) {
    if (-not (Test-Path $path)) { return }
    foreach ($line in Get-Content $path) {
        $trimmed = $line.Trim()
        if ($trimmed.Length -eq 0 -or $trimmed.StartsWith("#")) { continue }
        $pair = $trimmed.Split("=", 2)
        if ($pair.Length -ne 2) { continue }
        $name = $pair[0].Trim()
        $value = $pair[1].Trim().Trim('"').Trim("'")
        $existing = [Environment]::GetEnvironmentVariable($name, "Process")
        if ([string]::IsNullOrWhiteSpace($existing)) {
            Set-Item -Path "Env:$name" -Value $value
        }
    }
}

function Read-Secret([string]$label) {
    $secure = Read-Host $label -AsSecureString
    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
    try {
        return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
    } finally {
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
    }
}

function Get-CreatedAddress([string]$file, [string]$name) {
    if (-not (Test-Path $file)) { throw "Broadcast file not found: $file" }
    $json = Get-Content $file -Raw | ConvertFrom-Json
    foreach ($tx in $json.transactions) {
        if ($tx.contractName -eq $name -and $tx.contractAddress) {
            return $tx.contractAddress
        }
    }
    throw "No $name deployment in $file"
}

Import-DotEnv (Join-Path $root ".env")

if ([string]::IsNullOrWhiteSpace($env:BASE_SEPOLIA_RPC)) {
    $env:BASE_SEPOLIA_RPC = "https://sepolia.base.org"
}
if ([string]::IsNullOrWhiteSpace($env:LASNA_RPC)) {
    $env:LASNA_RPC = "https://lasna-rpc.rnk.dev/"
}
if ([string]::IsNullOrWhiteSpace($env:DEPLOYER_PRIVATE_KEY)) {
    $env:DEPLOYER_PRIVATE_KEY = Read-Secret "DEPLOYER_PRIVATE_KEY (used on Lasna and Base Sepolia)"
}
if ([string]::IsNullOrWhiteSpace($env:DEPLOYER_PRIVATE_KEY)) {
    throw "A deployer key is required."
}

# Lasna's base fee is 100 gwei. Foundry's default cap is twice that, and the node
# checks the wallet against the cap, so a 200 gwei cap prices this deploy out of a small balance.
$lasnaFee = @("--with-gas-price", "120gwei", "--priority-gas-price", "1gwei")

Write-Host "Deploying ClearanceReactive on Lasna"
forge script script/DeployReactive.s.sol:DeployReactive --rpc-url $env:LASNA_RPC --broadcast --slow @lasnaFee
if ($LASTEXITCODE -ne 0) { throw "ClearanceReactive deployment failed." }
$reactive = Get-CreatedAddress "broadcast/DeployReactive.s.sol/5318007/run-latest.json" "ClearanceReactive"
$env:REACTIVE_ADDRESS = $reactive
Write-Host "Reactive $reactive"

Write-Host "Deploying ClearanceAuction on Base Sepolia"
forge script script/DeployAuction.s.sol:DeployAuction --rpc-url $env:BASE_SEPOLIA_RPC --broadcast --slow
if ($LASTEXITCODE -ne 0) { throw "ClearanceAuction deployment failed." }
$auction = Get-CreatedAddress "broadcast/DeployAuction.s.sol/84532/run-latest.json" "ClearanceAuction"
$env:AUCTION_ADDRESS = $auction
Write-Host "Auction $auction"

Write-Host "Subscribing once on Lasna"
forge script script/ArmReactive.s.sol:ArmReactive --rpc-url $env:LASNA_RPC --broadcast --slow @lasnaFee
if ($LASTEXITCODE -ne 0) { throw "Reactive subscription failed." }

$proxy = "0x476F44b11F5C942c58f4c8E3d0300E5710743585"
$deposit = $env:CALLBACK_DEPOSIT_WEI
if ([string]::IsNullOrWhiteSpace($deposit)) { $deposit = "20000000000000000" }
Write-Host "Crediting the auction at the Base Sepolia callback proxy"
cast send $proxy "depositTo(address)" $auction --value $deposit --rpc-url $env:BASE_SEPOLIA_RPC --private-key $env:DEPLOYER_PRIVATE_KEY | Out-Host
if ($LASTEXITCODE -ne 0) { throw "Callback proxy deposit failed." }

$vault = cast call $auction "vault()(address)" --rpc-url $env:BASE_SEPOLIA_RPC
if ($LASTEXITCODE -ne 0) { throw "Could not read the deployed BondVault address." }
New-Item -ItemType Directory -Force -Path (Join-Path $root "deployments") | Out-Null
$record = @{
    reactive = $reactive
    auction = $auction
    vault = $vault
    callbackProxy = $proxy
    baseSepolia = 84532
    lasna = 5318007
} | ConvertTo-Json
Set-Content -Path (Join-Path $root "deployments/addresses.json") -Value $record -Encoding utf8
Write-Host "Wrote deployments/addresses.json"
Write-Host "Next: fund the deployer with Base Sepolia ETH and Lasna lREACT, then run script/measure.ps1"
