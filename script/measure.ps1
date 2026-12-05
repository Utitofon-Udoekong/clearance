# Bets the open loop, waits out the countdown, and lets anyone call closeWindow.
# That emits the origin. The Lasna callback settles it. Writes the measured latency
# and the three transaction hashes into the README markers.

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
    try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) }
    finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
}

Import-DotEnv (Join-Path $root ".env")
if ([string]::IsNullOrWhiteSpace($env:BASE_SEPOLIA_RPC)) { $env:BASE_SEPOLIA_RPC = "https://sepolia.base.org" }
if ([string]::IsNullOrWhiteSpace($env:LASNA_RPC)) { $env:LASNA_RPC = "https://lasna-rpc.rnk.dev/" }

$addressesPath = Join-Path $root "deployments/addresses.json"
if (-not (Test-Path $addressesPath)) { throw "Missing deployments/addresses.json. Run script/deploy.ps1 first." }
$addresses = Get-Content $addressesPath -Raw | ConvertFrom-Json
$auction = $addresses.auction
$reactive = $addresses.reactive

if ([string]::IsNullOrWhiteSpace($env:DEPLOYER_PRIVATE_KEY)) {
    $env:DEPLOYER_PRIVATE_KEY = Read-Secret "DEPLOYER_PRIVATE_KEY"
}

$rpc = $env:BASE_SEPOLIA_RPC
$key = $env:DEPLOYER_PRIVATE_KEY
$bond = "500000000000000" # 0.0005 ether

function Convert-Quantity($value) {
    $text = ([string]$value).Trim()
    if ($text.StartsWith("0x")) { return [Convert]::ToInt64($text, 16) }
    return [int64](($text -split "\s+")[0])
}

function Read-Loop([int64]$id) {
    $json = cast call $auction "getLoop(uint256)(uint8,bool,uint64,uint256,uint256,address,uint64,uint256,uint256,uint256,uint256,uint256,uint64)" $id --json --rpc-url $rpc
    return ($json | ConvertFrom-Json)
}

function Wait-Phase([int64]$loopId) {
    $deadline = (Get-Date).AddMinutes(6)
    $phase = 1
    while ((Get-Date) -lt $deadline) {
        Start-Sleep -Seconds 4
        $phase = Convert-Quantity (cast call $auction "phaseOf(uint256)(uint8)" $loopId --rpc-url $rpc)
        Write-Host "loop $loopId phase $phase"
        if ($phase -eq 2 -or $phase -eq 3) { return $phase }
    }
    throw "Callback did not settle auction $loopId within 6 minutes."
}

$id = Convert-Quantity (cast call $auction "loopCount()(uint256)" --rpc-url $rpc)
$loop = Read-Loop $id
if ([string]$loop[1] -eq "true") { throw "Loop $id is already waiting for its callback" }
$now = Convert-Quantity (cast block latest --field timestamp --rpc-url $rpc)
if ($now -ge (Convert-Quantity $loop[2])) {
    $bonds = Convert-Quantity $loop[4]
    if ($bonds -ne 0) { throw "Loop $id elapsed with $bonds stakes already posted." }
    Write-Host "Closing elapsed empty loop $id. The next window stays open for 20 seconds so the stake can land."
    cast send $auction "setBettingWindow(uint64)" 20 --rpc-url $rpc --private-key $key | Out-Null
    cast send $auction "closeWindow()" --rpc-url $rpc --private-key $key | Out-Null
    Wait-Phase $id | Out-Null
    Start-Sleep -Seconds 3
    cast send $auction "advance()" --rpc-url $rpc --private-key $key | Out-Null
    cast send $auction "setBettingWindow(uint64)" 5 --rpc-url $rpc --private-key $key | Out-Null
    $id = Convert-Quantity (cast call $auction "loopCount()(uint256)" --rpc-url $rpc)
    $loop = Read-Loop $id
    if ([string]$loop[1] -eq "true") { throw "Loop $id is already waiting for its callback" }
}

Write-Host "Posting one minimum up 2x stake on loop $id"
$requiredHouse = [int64]$bond
$house = Convert-Quantity (cast call $auction "house()(uint256)" --rpc-url $rpc)
if ($house -lt $requiredHouse) {
    $houseFunding = $requiredHouse - $house
    Write-Host "Funding house with $houseFunding wei for the 2x stake"
    cast send $auction "fundHouse()" --value $houseFunding --rpc-url $rpc --private-key $key | Out-Null
}
cast send $auction "postBond(bool,uint8,uint256)" true 2 $bond --value $bond --rpc-url $rpc --private-key $key | Out-Null

$loop = Read-Loop $id
$windowEnd = Convert-Quantity $loop[2]
$now = Convert-Quantity (cast block latest --field timestamp --rpc-url $rpc)
$wait = [Math]::Max(0, $windowEnd - $now + 1)
if ($wait -gt 0) {
    Write-Host "Waiting $wait seconds for the betting window to close"
    Start-Sleep -Seconds $wait
}

Write-Host "Closing the window. closeWindow emits AnswerUpdated with BaseTime.timestampMs()"
$releaseJson = cast send $auction "closeWindow()" --json --rpc-url $rpc --private-key $key | ConvertFrom-Json
$originHash = $releaseJson.transactionHash
$originBlock = Convert-Quantity $releaseJson.blockNumber
Write-Host "Origin $originHash block $originBlock"

$phase = Wait-Phase $id
if ($phase -ne 2 -and $phase -ne 3) {
    throw "Callback did not settle auction $id within 6 minutes. Origin tx: $originHash"
}

$env:CLEARANCE_AUCTION = $auction
$env:CLEARANCE_VAULT = $addresses.vault
$env:CLEARANCE_REACTIVE = $reactive
$env:CLEARANCE_AUCTION_ID = "$id"
$env:CLEARANCE_ORIGIN_HASH = $originHash
$env:CLEARANCE_ORIGIN_BLOCK = "$originBlock"
node (Join-Path $PSScriptRoot "record-measurement.mjs")
