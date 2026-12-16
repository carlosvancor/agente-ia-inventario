# Arranque con HTTPS contra la API de inventario.
#
# POR QUE EXISTE ESTE SCRIPT
#   Este servicio habla con la API de inventario por https://localhost, y ese certificado lo emite
#   la CA interna de Caddy, que no esta en el almacen de confianza del sistema.
#   Node necesita NODE_EXTRA_CA_CERTS apuntando a la raiz de esa CA. Sin ella:
#
#       TypeError: fetch failed
#       cause: UNABLE_TO_GET_ISSUER_CERT_LOCALLY
#
# POR QUE NO VA EN EL .env
#   Node lee NODE_EXTRA_CA_CERTS al arrancar, ANTES de ejecutar una sola linea de
#   JavaScript. Repo A carga su configuracion con `dotenv/config` (src/index.ts:1),
#   que corre despues: para entonces el almacen de certificados ya esta construido
#   y la variable se ignora. Tiene que estar en el entorno del PROCESO.
#
# LO QUE ESTE SCRIPT NO HACE, A PROPOSITO
#   No usa NODE_TLS_REJECT_UNAUTHORIZED=0 ni --insecure. Desactivar la validacion
#   TLS la desactivaria para TODO el proceso, no solo para la API de inventario: cambiaria un
#   problema de confianza por un agujero. Aqui se confia en una CA concreta.
#
# USO
#   .\scripts\start-https.ps1
#   (equivale a `npm run dev`, pero con la CA interna ya confiada)

$ErrorActionPreference = "Stop"

# ── Rutas ────────────────────────────────────────────────────────────────────
# La raiz real de Repo A se deduce de la ubicacion de este script, no del
# directorio actual: asi funciona igual desde cualquier carpeta.
$repoRoot = Split-Path -Parent $PSScriptRoot
$certRoot = "<ruta-plataforma>"
$caPath   = Join-Path $certRoot "docker-data\caddy\caddy\pki\authorities\local\root.crt"

# ── Guardas ──────────────────────────────────────────────────────────────────
if ((Get-Item -LiteralPath $repoRoot).PSDrive.Name -ne "D") {
    throw "ABORTADO: Repo A no esta en la unidad D (encontrado en $((Get-Item -LiteralPath $repoRoot).PSDrive.Name)). Revisa la instalacion."
}
if (-not (Test-Path -LiteralPath $caPath)) {
    Write-Host ""
    Write-Host "  ERROR: no se encuentra el certificado raiz de la CA interna de Caddy." -ForegroundColor Red
    Write-Host "         Esperado bajo: $certRoot" -ForegroundColor Red
    Write-Host ""
    Write-Host "  Causas habituales:" -ForegroundColor Yellow
    Write-Host "    - El proxy local nunca se ha levantado con HTTPS (Caddy aun no ha emitido la CA)."
    Write-Host "    - Se borro o se movio el volumen de datos de Caddy."
    Write-Host "    - La ubicacion de docker-data cambio."
    Write-Host ""
    Write-Host "  Arranca el proxy local y vuelve a intentarlo. NO desactives la validacion TLS." -ForegroundColor Yellow
    exit 1
}
$caFull = [System.IO.Path]::GetFullPath($caPath)
if (-not $caFull.StartsWith($certRoot, [StringComparison]::OrdinalIgnoreCase)) {
    throw "ABORTADO: el certificado resuelto queda fuera de la raiz esperada."
}

# Traza minima: se confirma QUE certificado se usa, sin volcar su contenido.
$cert = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2($caFull)
Write-Host ""
Write-Host "  CA interna localizada" -ForegroundColor Green
Write-Host "    sujeto        : $($cert.Subject)"
Write-Host "    huella (16)   : $($cert.Thumbprint.Substring(0,16))..."
Write-Host "    vigente hasta : $($cert.NotAfter.ToString('yyyy-MM-dd'))"
if ($cert.NotAfter -lt (Get-Date)) {
    Write-Host "    AVISO: la CA raiz esta CADUCADA. Node rechazara la conexion." -ForegroundColor Red
}

# ── Arranque ─────────────────────────────────────────────────────────────────
# La variable se define SOLO en este proceso y se hereda al hijo (npm -> node).
# No se escribe en ningun archivo. El bloque finally la retira al terminar.
$previa = $env:NODE_EXTRA_CA_CERTS
try {
    $env:NODE_EXTRA_CA_CERTS = $caFull
    Write-Host "    NODE_EXTRA_CA_CERTS definida para este proceso" -ForegroundColor Green
    Write-Host ""
    Push-Location $repoRoot
    try {
        & npm.cmd run dev
        $codigo = $LASTEXITCODE
    }
    finally {
        Pop-Location
    }
}
finally {
    # Restaura el valor anterior (o la elimina si no habia ninguno), de modo que
    # la sesion del operador queda como estaba.
    if ($null -eq $previa) {
        Remove-Item env:NODE_EXTRA_CA_CERTS -ErrorAction SilentlyContinue
    } else {
        $env:NODE_EXTRA_CA_CERTS = $previa
    }
}

exit $codigo
