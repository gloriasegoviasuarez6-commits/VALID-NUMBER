# Validador WhatsApp v17 (DIGI + Vodafone)

## Variables de entorno
Puedes ponerlas en el archivo `.env` (local) o en Railway → Variables.

| Variable | Descripción |
|---|---|
| `BOT_TOKEN` | **Obligatoria.** Token de @BotFather |
| `ALLOWED_ID` | Tu ID de persona (positivo). Si está vacío se usa el username |
| `ALLOWED_CHAT_ID` | ID del grupo (negativo, opcional). Escribe `/id` en el grupo para verlo |
| `ALLOWED_USERNAME` | Por defecto `K11000K` |
| `DATA_DIR` | Carpeta de sesión y listas. En Railway: `/data` |
| `MAX_SCAN` | Escaneos por validación (por defecto 1600) |

## Railway
1. Sube el proyecto a GitHub y crea el servicio desde el repo.
2. Añade las variables de arriba.
3. Crea un **Volume** montado en `/data` y pon `DATA_DIR=/data`. Sin volumen, sesión y listas se pierden en cada deploy.

## Local
```bash
npm install
BOT_TOKEN=xxxx node index.js
```

## Comandos
`/id` · `/start` · `/conectar` · `/validar` · `/estado` · `/parar` · `/listas` · `/desconectar`

## Grupo
1. Añade el bot al grupo.
2. En @BotFather: `/setprivacy` → tu bot → **Disable** (si no, no recibe el nombre de la lista).
3. Usa los comandos en el grupo; solo responde a tu usuario/ID.

## Operadores
DIGI, Vodafone, Movistar, Orange y Todos. Los prefijos son aproximados: con la portabilidad el prefijo no garantiza el operador actual.
