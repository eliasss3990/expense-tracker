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

Los errores tienen la forma `{ "codigo": "…", "mensaje": "…" }`.
