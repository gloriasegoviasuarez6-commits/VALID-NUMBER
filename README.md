# WhatsApp Multicuenta v19 — contactos con permiso

## Menús
- Sin cuentas: **Conectar | Leads**.
- Con cuentas: **Multicuenta | Cuentas | Leads**.
- Cabecera: **Bienvenido (usuario) 🏧** y **¿Qué deseas hacer?**.

## Multicuenta
1. Pulsa **Multicuenta → Añadir cuenta (QR)**.
2. Escanea el QR desde WhatsApp → Dispositivos vinculados → Vincular.
3. Añade otras cuentas repitiendo el proceso. Cada cuenta tiene su propia carpeta de sesión.
4. En **Cuentas**, selecciona una cuenta y pulsa **Usar esta cuenta**. La estrella identifica la activa.
5. Desde esa misma pantalla puedes reconectar o desvincular una cuenta individual, con confirmación. Las demás no se modifican.

Cancelar el QR detiene esa vinculación y vuelve al menú. Las sesiones guardadas se restauran al iniciar. La sesión antigua de `auth_session` se copia automáticamente la primera vez, sin borrar el original. No ejecutes la versión antigua y esta a la vez.

Una comprobación conserva la cuenta con la que comenzó aunque cambies la activa. Si esa cuenta se desconecta, se interrumpe la comprobación: no se rota a otra cuenta. Para desvincular una cuenta que está comprobando contactos, detén antes la tarea.

## Leads: importar contactos propios o con consentimiento
Esta versión elimina la generación aleatoria, el filtrado por operador y la búsqueda de nombres o perfiles. Solo comprueba los números que tú importes y después de confirmar que tienes permiso.

1. **Leads → Importar contactos**.
2. Envía un TXT con un teléfono por línea, un CSV con el teléfono en la primera columna, o pega las líneas en el chat.
3. Incluye siempre el prefijo internacional: `+34612345678`, `0034612345678` o `34612345678`. No se infiere el país.
4. Confirma **Tengo permiso · comprobar**. La importación caduca a los 15 minutos.
5. Recibirás el resumen y un TXT con los contactos que WhatsApp haya confirmado. Las respuestas incompletas se cuentan como no concluyentes, no como negativas.

Límite: 1 MB y 1600 contactos únicos por importación de forma predeterminada. Se admiten separadores CSV coma, punto y coma y tabulación. Los números repetidos se eliminan. Solo se utiliza la primera columna; las demás no se almacenan.

Las listas se guardan en `contactos_guardados`. El menú ofrece las 30 más recientes; los archivos anteriores permanecen en el volumen. No se incorporan las antiguas listas generadas por escaneo. Las importaciones pendientes se mantienen en memoria, y se pierden si reinicias. El archivo temporal descargado se borra tras procesarlo. Los resultados guardados no se eliminan automáticamente: bórralos del volumen cuando ya no los necesites.

## Configuración
Se conserva el archivo `.env` incluido. También se aceptan variables de entorno:

| Variable | Uso |
|---|---|
| `BOT_TOKEN` | Token de Telegram. También acepta `TELEGRAM_TOKEN` o `TOKEN`. |
| `ALLOWED_ID` | ID positivo del usuario autorizado; se recomienda configurarlo. |
| `ALLOWED_USERNAME` | Alternativa si no hay ID, por defecto `K11000K`. |
| `ALLOWED_CHAT_ID` | Grupo autorizado opcional. Los chats privados del usuario autorizado siguen permitidos. |
| `DATA_DIR` | Carpeta persistente. En Railway, `/data`. |
| `MAX_CONTACTS` | Máximo por importación, por defecto 1600, límite superior 5000. Sustituye a `MAX_SCAN`. |

## Instalación
```sh
npm install
npm start
```

En Railway, conecta un volumen a `/data` y define `DATA_DIR=/data`. Conserva y protege ese volumen: contiene las sesiones de WhatsApp y los resultados. Sin volumen se pierden en los despliegues. Ejecuta una sola instancia del bot.

Comandos: `/start`, `/conectar`, `/cuentas`, `/leads`, `/validar`, `/estado`, `/parar`, `/listas`, `/desconectar`, `/id`.

Para importar en un grupo, desactiva la privacidad del bot mediante BotFather si Telegram no le entrega los archivos o mensajes. Los resultados enviados al grupo serán visibles para sus participantes; usa el chat privado para contactos sensibles.

El funcionamiento depende de Telegram y de Baileys/WhatsApp. Usa únicamente cuentas que controles y respeta las condiciones del servicio. Las pruebas del paquete son locales con servicios simulados; no verifican una vinculación real ni garantizan la compatibilidad futura de WhatsApp.
