# Deploys Clearance onto a local Anvil (chain id 31337) and etches BaseTime.
# Uses Anvil's published default account. Refuses any other chain id.

param(
    [string]$RpcUrl = "http://127.0.0.1:8545"
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
$env:Path = "$env:USERPROFILE\.foundry\bin;" + $env:Path

$rpc = $RpcUrl
$chain = (cast chain-id --rpc-url $rpc).Trim()
if ($chain -ne "31337") { throw "local.ps1 only runs against chain id 31337 (got $chain)" }

# Anvil's published test account 0. Never use this key outside local Anvil.
$pk = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"
$proxy = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"
$baseTime = "0x4200000000000000000000000000000000000030"
$system = "0x8888888888888888888888888888888888888888"

function New-Contract([string]$spec, [string[]]$createArgs) {
    $output = & forge create $spec --rpc-url $rpc --private-key $pk --broadcast @createArgs
    $line = $output | Select-String -Pattern "Deployed to:\s+(0x[0-9a-fA-F]{40})" | Select-Object -First 1
    if (-not $line) { throw "forge create failed for $spec`n$output" }
    return $line.Matches[0].Groups[1].Value
}

$stub = New-Contract "src/dev/BaseTimeStub.sol:BaseTimeStub" @()
$stubCode = (cast code $stub --rpc-url $rpc).Trim()
cast rpc anvil_setCode $baseTime $stubCode --rpc-url $rpc | Out-Null
cast send $baseTime "setTimestampMillisPart(uint16)" 0 --rpc-url $rpc --private-key $pk | Out-Null

$systemStub = New-Contract "test/SystemStub.sol:SystemStub" @()
$systemCode = (cast code $systemStub --rpc-url $rpc).Trim()
cast rpc anvil_setCode $system $systemCode --rpc-url $rpc | Out-Null

$reactive = New-Contract "src/ClearanceReactive.sol:ClearanceReactive" @("--constructor-args", "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266", "84532")
$auction = New-Contract "src/ClearanceAuction.sol:ClearanceAuction" @("--constructor-args", $proxy, $reactive, "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266")
cast send $reactive "setAuction(address)" $auction --rpc-url $rpc --private-key $pk | Out-Null
cast send $auction "fundHouse()" --value 10ether --rpc-url $rpc --private-key $pk | Out-Null

Write-Output "AUCTION=$auction"
Write-Output "REACTIVE=$reactive"
Write-Output "PROXY=$proxy"
