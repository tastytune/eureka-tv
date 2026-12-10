# Eureka · divulgación científica para Google TV

Parte web de la app **Eureka** (Haier Google TV). La app de la tele carga esta web desde GitHub Pages
al arrancar; si no hay conexión, usa la copia que lleva dentro.

- **`content.json`** — secciones, canales de YouTube y podcasts. Es lo único que hay que tocar para cambiar contenidos.
- `index.html`, `app.js`, `styles.css` — la interfaz.

Para añadir un canal: copia una línea de `content.json` y cambia `nombre` e `id` (el ID del canal empieza por `UC…`).
`"es": true` marca canales en español. Una sección con `"novedades": false` no entra en Tendencias/Novedades.

Los cambios en `content.json` se ven al volver a abrir la app; los de código, en unos 10 minutos (caché de GitHub Pages).

Made by: Tastytune y Juniper 2026
