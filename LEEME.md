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
- `CONTACTO`: a dónde te escribe la gente si algo no anda. Si no la cargás, se usa `pokerhood.contacto@proton.me`. Puede ser otro mail o un link (`https://...`).

Sin `DATABASE_URL` la página funciona igual, pero las cuentas se borran cada vez que el servidor se duerme.

## Grupos, mesas abiertas y aprender
- **Grupos:** cada uno crea su grupo, invita con un link (`?g=CODIGO`) y define cuánto vale una ficha
  (pesos, birras, lo que quieran). Las mesas del grupo son solo para sus miembros y tienen su propio ranking.
- **Grupos públicos, apagados:** los de la página (Principiantes, Torneos…) y los que cualquiera podía encontrar se prenden con `GRUPOS_PUBLICOS=1` en Render. Apagados no se borra nada: todos los grupos son privados.
- **Mail mensual:** la página se manda un mail por mes al contacto, para que la clave de Brevo no se venza por falta de uso.
- **Mesas abiertas (Online), apagadas:** se prenden con `ONLINE=1` en Render. Se juega con cualquiera, con fichas de juego que no valen nada y no se compran.
  Cada cuenta arranca con 10.000; si te quedan menos de 2.000, recargás gratis hasta 10.000 una vez cada 12 horas.
  El rating sube o baja según las ciegas grandes ganadas o perdidas en cada mano.
- **Aprender:** `aprender.html`, con las manos, trucos y un jueguito de "¿qué mano gana?".
- **Términos:** `terminos.html`. Para crear cuenta hay que ser mayor de 18 y aceptarlos.

## Login con Google (opcional)
Las cuentas con usuario y contraseña andan sin hacer nada. Para sumar el botón "Continuar con Google":
1. Entrá a https://console.cloud.google.com → creá un proyecto → "APIs y servicios" → "Pantalla de consentimiento de OAuth" (tipo Externo, completá nombre y mail).
2. "Credenciales" → "Crear credenciales" → "ID de cliente de OAuth" → tipo "Aplicación web".
3. En "Orígenes autorizados de JavaScript" poné la dirección de tu página en Render (por ejemplo `https://pokerhood.onrender.com`; antes `https://poker-con-los-pibes.onrender.com`).
4. Copiá el "ID de cliente" (termina en `.apps.googleusercontent.com`) y agregalo en Render → Environment como `GOOGLE_CLIENT_ID`.
Si no está puesto, el botón de Google simplemente no aparece.


## Mudanza a otra dirección de Render

La dirección actual es **https://pokerhood.onrender.com**. El servicio viejo (`poker-con-los-pibes.onrender.com`) queda con `MUDADO_A` para redirigir los links viejos.

La dirección `.onrender.com` no se puede cambiar. Para pasar a otra:

1. Crear un servicio nuevo en Render con este mismo repo y las mismas variables (`DATABASE_URL`, `GOOGLE_CLIENT_ID`).
2. Agregar la dirección nueva en Google Cloud → Credenciales → el cliente web → "Orígenes autorizados de JavaScript".
3. En el servicio viejo, agregar la variable `MUDADO_A` con la dirección nueva (por ejemplo `https://pokerhood.onrender.com`).
   Desde ese momento el servicio viejo no juega ni toca la base: solo manda cada link viejo a la dirección nueva.

## Mails (recuperar la contraseña)

Render gratis bloquea el envío de mails por SMTP, así que la página manda los mails por la API web de **Brevo** (gratis hasta 300 por día).

1. Creá una cuenta gratis en brevo.com.
2. En *Senders, domains & dedicated IPs → Senders*, agregá y verificá el mail que va a aparecer como remitente (`pokerhood.contacto@proton.me`).
3. En *SMTP & API → API keys*, creá una clave.
4. En Render → el servicio pokerhood → *Environment*, agregá `BREVO_API_KEY` con esa clave.

`MAIL_FROM` y `URL_PUBLICA` solo hacen falta si cambian el remitente o la dirección de la página. Sin `BREVO_API_KEY`, "¿Te olvidaste la contraseña?" avisa que el envío de mails todavía no está activado.
