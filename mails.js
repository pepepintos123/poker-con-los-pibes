// Cómo se ven los mails de Pokerhood: la misma tarjeta oscura de la pantalla de entrada.
// Va con tablas y estilos en línea porque los programas de correo ignoran casi todo el CSS.
const esc = t => String(t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const F = "font-family:Poppins,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;";
const C = { fondo: '#0b110e', tarjeta: '#141d19', borde: '#2a3a33', tinta: '#eef4f0', texto: '#c6d1cb', suave: '#9baba2', oro: '#efa83e', oroTinta: '#1c1307' };

// resumen: lo que se lee en la lista de mails, al lado del asunto · parrafos y pie: HTML ya escapado
function tarjeta({ base, titulo, resumen, parrafos, boton, link, pie, contacto }) {
  const p = (t, color, tam, abajo) => `<p style="margin:0 0 ${abajo}px;${F}font-size:${tam}px;line-height:1.55;color:${color}">${t}</p>`;
  return `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark"><meta name="supported-color-schemes" content="dark"><title>${esc(titulo)}</title></head>
<body style="margin:0;padding:0;background:${C.fondo}" bgcolor="${C.fondo}">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:${C.fondo}">${esc(resumen)}${'&#8199;&#847; '.repeat(40)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${C.fondo}" style="background:${C.fondo}"><tr><td align="center" style="padding:32px 14px 40px">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${C.tarjeta}" style="max-width:480px;background:${C.tarjeta};border:1px solid ${C.borde};border-radius:24px;border-collapse:separate"><tr><td align="center" style="padding:34px 26px 30px">
    <a href="${esc(base)}" style="text-decoration:none;color:${C.tinta}"><img src="${esc(base)}/mail-logo.png" width="190" height="118" alt="POKERHOOD" style="display:block;border:0;${F}font-size:26px;font-weight:700;letter-spacing:2px;color:${C.tinta}"></a>
    <h1 style="margin:26px 0 12px;${F}font-size:25px;line-height:1.25;font-weight:700;color:${C.tinta}">${esc(titulo)}</h1>
    ${parrafos.map(t => p(t, C.texto, 16, 14)).join('\n    ')}
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:12px 0 22px;border-collapse:separate"><tr><td align="center" bgcolor="${C.oro}" style="background:${C.oro};border-radius:14px">
      <a href="${esc(link)}" style="display:block;padding:17px 20px;${F}font-size:17px;line-height:1.2;font-weight:700;color:${C.oroTinta};text-decoration:none;border-radius:14px">${esc(boton)}</a></td></tr></table>
    ${pie.map((t, i) => p(t, C.suave, 14, i < pie.length - 1 ? 10 : 0)).join('\n    ')}
  </td></tr></table>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:480px"><tr><td align="center" style="padding:22px 20px 0">
    ${p('Póker con tus amigos, cada uno desde su celu.' + (contacto ? `<br>¿Necesitás ayuda? <a href="mailto:${esc(contacto)}" style="color:${C.oro};text-decoration:underline">${esc(contacto)}</a>` : ''), C.suave, 13, 0)}
  </td></tr></table>
</td></tr></table></body></html>`;
}

function mailClave({ base, nombre, usuario, link, contacto }) {
  return {
    asunto: 'Recuperá tu contraseña de Pokerhood',
    html: tarjeta({ base, contacto, link, titulo: 'Recuperá tu cuenta', resumen: 'Tocá el botón y elegí una contraseña nueva. Vence en 1 hora.', boton: 'Elegir contraseña nueva',
      parrafos: [`Hola <b style="color:${C.tinta}">${esc(nombre)}</b>, pediste cambiar tu contraseña. Tocá el botón, elegí una nueva y volvés a la mesa.`],
      pie: [`Tu usuario es <b style="color:${C.texto}">${esc(usuario)}</b>. El botón sirve una sola vez y vence en 1 hora.`, '¿No fuiste vos? Ignorá este mail: tu contraseña sigue siendo la misma.'] }),
    texto: `Hola ${nombre}:\n\nPediste cambiar tu contraseña de Pokerhood. Entrá acá para elegir una nueva (sirve una sola vez y vence en 1 hora):\n\n${link}\n\nTu usuario es ${usuario}.\n¿No fuiste vos? Ignorá este mail: tu contraseña sigue siendo la misma.${contacto ? `\n\n¿Necesitás ayuda? ${contacto}` : ''}`,
  };
}
function mailMensual({ base, n }) {
  const lista = [[n.cuentas, 'cuentas'], [n.grupos, 'grupos'], [n.partidas, 'partidas terminadas'], [n.mes, 'de ellas, en los últimos 30 días']];
  return {
    asunto: 'Pokerhood: los mails andan bien',
    html: tarjeta({ base, link: base, titulo: 'Todo en orden', resumen: 'Los mails de la página están saliendo bien.', boton: 'Abrir Pokerhood',
      parrafos: ['Los mails de la página están saliendo bien. No tenés que hacer nada.', lista.map(([x, t]) => `<b style="color:${C.tinta}">${Number(x) || 0}</b> ${esc(t)}`).join('<br>')],
      pie: ['Este mail sale una vez por mes, mientras alguien use la página. Si un mes no llega, revisá la clave de Brevo en Render: sin ella, nadie puede recuperar su contraseña.'] }),
    texto: `Los mails de Pokerhood están saliendo bien. No tenés que hacer nada.\n\n${lista.map(([x, t]) => `- ${Number(x) || 0} ${t}`).join('\n')}\n\nEste mail sale una vez por mes, mientras alguien use la página. Si un mes no llega, revisá la clave de Brevo en Render: sin ella, nadie puede recuperar su contraseña.`,
  };
}
module.exports = { mailClave, mailMensual };
