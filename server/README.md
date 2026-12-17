# Servidor

Recibe los correos de los bancos, los interpreta y deja los movimientos listos para que la app los descargue.

## Desarrollo

```bash
npm ci
npm run check   # tipos
npm test
npm run build

DATA_DIR=/tmp/gastos npm start   # GET /healthz
```

## Configuración

| Variable | Por defecto |
|---|---|
| `DATA_DIR` | obligatoria: carpeta de los datos |
| `PORT` | 8096 |
| `LOG_LEVEL` | `info` (`fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent`) |

## Receptor de correo

Proceso aparte, el único expuesto a internet: recibe por SMTP y deja cada mensaje en la cola.

```bash
npm run build
COLA_DIR=/tmp/cola ALIAS_FILE=/tmp/alias SMTP_NOMBRE=correo.ejemplo.test SMTP_ORIGEN=cualquiera node dist/receptor/index.js
```

| Variable | Por defecto |
|---|---|
| `COLA_DIR` | obligatoria: carpeta de la cola, compartida con el servidor (mismo usuario) |
| `ALIAS_FILE` | obligatoria: casillas que reciben correo |
| `SMTP_NOMBRE` | obligatoria: nombre con el que saluda |
| `SMTP_PORT` | 2525 |
| `SMTP_ORIGEN` | `google`: solo acepta correo que llegue desde Google (rangos de su registro SPF). `cualquiera`, solo para desarrollar |
| `TLS_KEY_FILE`, `TLS_CERT_FILE` | van juntas; activan STARTTLS (TLS 1.2 o más). Al renovar el certificado hay que reiniciar |

El archivo de casillas tiene una dirección por línea y **termina en salto de línea**; se reemplaza escribiendo un temporal y renombrándolo.

Los errores tienen la forma `{ "codigo": "…", "mensaje": "…" }`.
