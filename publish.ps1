# Builds AFK Client into .\dist\AfkClient: AfkClient.exe (self-contained) and engine\ (portable Node.js, the engine
# scripts, and its libraries with the Minecraft data cut down to the versions the client offers).
# Then runs the engine test against the packaged engine, so a cut that went too far fails here and not for the user.
param([string]$Version = '', [string]$Out = '')
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$src = "$root\src\AfkClient.Engine"
$node = "$root\third_party\node\node.exe"
$out = if ($Out) { Join-Path $root $Out } else { "$root\dist\AfkClient" }
$engine = "$out\engine"

if (-not (Test-Path $node)) { throw "Portable Node.js is missing: $node" }
if (-not (Test-Path "$src\node_modules\minecraft-protocol")) { throw "The engine's libraries are missing; run npm install in $src" }

# 1. The engine's own tests, on the newest and the oldest version offered.
foreach ($v in '26.1', '1.21.8') {
    & $node "$src\test\engine-test.js" $v | Where-Object { $_ -match '^(== |FAIL)' }
    if ($LASTEXITCODE -ne 0) { throw "Engine test failed on $v; nothing was published." }
}

& $node "$src\test\checksum-test.js" | Where-Object { $_ -match '1.21.11 chat_command_signed|^(== |FAIL)' }
if ($LASTEXITCODE -ne 0) { throw 'Chat checksum test failed; nothing was published.' }

# Chat as a real server checks it (the kicks for chat validation), and accounts kicked all at once coming back.
foreach ($v in '26.1', '1.21.11', '1.21.8') {
    & $node "$src\test\chat-test.js" $v | Where-Object { $_ -match '^(== |FAIL)' }
    if ($LASTEXITCODE -ne 0) { throw "Chat test failed on $v; nothing was published." }
}
& $node "$src\test\reconnect-test.js" '1.21.11' 25596 5 3 | Where-Object { $_ -match '^(== |FAIL)' }
if ($LASTEXITCODE -ne 0) { throw 'Reconnect test failed; nothing was published.' }

# 2. The window.
if (Test-Path $out) { Remove-Item $out -Recurse -Force }
dotnet publish "$root\src\AfkClient.App\AfkClient.App.csproj" -c Release -r win-x64 --self-contained true `
    -p:PublishSingleFile=true -p:IncludeNativeLibrariesForSelfExtract=true -p:EnableCompressionInSingleFile=true `
    -p:DebugType=none -o $out --nologo -v q $(if ($Version) { "-p:Version=$Version" })
if ($LASTEXITCODE -ne 0) { throw 'Publish failed.' }

# 3. The engine.
New-Item -ItemType Directory -Force $engine | Out-Null
Copy-Item $node, "$root\third_party\node\LICENSE" $engine
Copy-Item "$src\engine.js", "$src\bot.js", "$src\auth.js", "$src\text.js", "$src\chatsend.js", "$src\package.json" $engine

# Minecraft data: keep the common tables and the folders the five versions point to; the rest is 480 MB of
# other versions and Bedrock that nothing here reads.
$versions = '1.21.8', '1.21.9', '1.21.10', '1.21.11', '26.1'
$keep = & $node -e "const dp=require(process.argv[1]);const s=new Set(['common']);for(const v of process.argv.slice(2))for(const p of Object.values(dp.pc[v]))s.add(p.replace('pc/',''));console.log([...s].join(','))" "$src\node_modules\minecraft-data\minecraft-data\data\dataPaths.json" @versions
$keep = $keep.Trim().Split(',')
$data = "$src\node_modules\minecraft-data\minecraft-data\data"
$exclude = @()
$exclude += Get-ChildItem "$data\pc" -Directory | Where-Object { $keep -notcontains $_.Name } | ForEach-Object FullName
$exclude += Get-ChildItem "$data\bedrock" -Directory | Where-Object { $_.Name -ne 'common' } | ForEach-Object FullName
$exclude += "$src\node_modules\.cache"
robocopy "$src\node_modules" "$engine\node_modules" /E /NFL /NDL /NJH /NJS /NP /XD $exclude | Out-Null
if ($LASTEXITCODE -ge 8) { throw "Copying the engine's libraries failed ($LASTEXITCODE)." }
$global:LASTEXITCODE = 0

# 4. The packaged engine must still work after the cut.
$env:AFK_ENGINE = "$engine\engine.js"
foreach ($v in '26.1', '1.21.11', '1.21.9', '1.21.8') {
    & $node "$src\test\engine-test.js" $v | Where-Object { $_ -match '^(== |FAIL)' }
    if ($LASTEXITCODE -ne 0) { Remove-Item Env:AFK_ENGINE; throw "The packaged engine failed on $v." }
}
Remove-Item Env:AFK_ENGINE

$size = (Get-ChildItem $out -Recurse -File | Measure-Object Length -Sum).Sum
'{0}  {1:N0} MB in all' -f $out, ($size / 1MB)
'SHA-256 AfkClient.exe ' + (Get-FileHash "$out\AfkClient.exe" -Algorithm SHA256).Hash
