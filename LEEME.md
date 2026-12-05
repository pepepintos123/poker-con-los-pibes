# Póker entre amigos

Mesa de Texas Hold'em online con salas. Caja de 5.000, ciegas 100/200 (el líder las sube a 200/400).
Sin tiempo por jugada. Nadie necesita cuenta.

## Cómo se usa
1. Entrás al link y tocás **Crear sala**. Te da un código de 4 letras y quedás de **líder**.
2. Tocás **Pasar por WhatsApp** y les mandás el link a los pibes.
3. Cada uno abre el link, pone su nombre y toca **Sentarme**. Con dos sentados, arranca solo.

El líder puede: pasar (o mandar al mazo) por el que se colgó, subir las ciegas, pausar,
sacar a alguien, darle el mando a otro y reiniciar la mesa.

## Subirlo a Render (gratis)
1. Subí esta carpeta a un repo de GitHub.
2. En render.com: New → Web Service → elegí el repo.
3. Build command: `npm install` · Start command: `node server.js` · Instance type: Free.
4. Deploy. Te da un link tipo `https://poker-xxxx.onrender.com`. Ese es el link de la página.

## Bueno saber
- Si nadie entra por 15 minutos el servidor se duerme; el primero que abre el link espera ~1 minuto.
- Las salas y cuentas viven mientras el servidor está prendido. Antes de cerrar la noche, anotá la tabla de Cuentas.
- Si a alguien se le corta, que vuelva a abrir el link desde el mismo teléfono: recupera su lugar y sus fichas.

## Probar en tu compu
`npm install` y después `npm start`, y abrí http://localhost:3000


## Cuentas y base de datos (Neon)
Para que las cuentas, los PINs y las mesas no se borren cuando Render reinicia el servidor,
la página guarda todo en una base Postgres gratis de Neon.

En Render → tu servicio → Environment, agregá:
- `DATABASE_URL`: la "connection string" que te da Neon (empieza con `postgresql://`).
- `ADMIN_USUARIO`: tu usuario de la página (por ejemplo `nacho`). Ese usuario puede resetear PINs.

Sin `DATABASE_URL` la página funciona igual, pero las cuentas se borran cada vez que el servidor se duerme.
