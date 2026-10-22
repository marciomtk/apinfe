/*
 * Modelos de e-mail transacional: HTML com estilos inline e layout em tabela (compatível com clientes
 * antigos, como o Outlook desktop). A marca é um selo em HTML puro, sem imagem remota (bloqueada por padrão).
 */
const COR_MARCA = '#14294a';
const COR_BOTAO = '#2687e9';

const escapar = (texto: string) => texto.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function layoutBase({ previa, conteudo }: { previa: string; conteudo: string }) {
  return `<!doctype html>
<html lang="pt-BR">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Rino ERP</title>
  </head>
  <body style="margin:0; padding:0; background-color:#f1f4f9; font-family:Arial, Helvetica, sans-serif;">
    <div style="display:none; max-height:0; overflow:hidden; opacity:0;">${previa}</div>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f1f4f9; padding:32px 16px;">
      <tr>
        <td align="center">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px; background-color:#ffffff; border-radius:16px; overflow:hidden; border:1px solid #e2e5ea;">
            <tr>
              <td style="padding:32px 32px 24px 32px; text-align:center; border-bottom:1px solid #eef0f3;">
                <table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 auto;">
                  <tr>
                    <td style="width:40px; height:40px; background-color:${COR_MARCA}; border-radius:10px; text-align:center; vertical-align:middle;">
                      <span style="font-family:Arial, Helvetica, sans-serif; font-size:18px; font-weight:700; color:#ffffff; line-height:40px;">R</span>
                    </td>
                    <td style="padding-left:10px; font-family:Arial, Helvetica, sans-serif; font-size:20px; font-weight:700; color:#1a1d22; vertical-align:middle;">
                      Rino ERP
                    </td>
                  </tr>
                </table>
              </td>
            </tr>
            <tr>
              <td style="padding:32px;">
                ${conteudo}
              </td>
            </tr>
            <tr>
              <td style="padding:20px 32px; background-color:#f7f8fa; text-align:center; font-family:Arial, Helvetica, sans-serif; font-size:12px; color:#8a919e;">
                Este é um e-mail automático — por favor, não responda.<br />
                RinoCode Tecnologia &middot; Rino ERP
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`;
}

/** "Esqueci minha senha": botão com o link de redefinição */
export function modeloRedefinirSenha({ nome, link, area, validadeMinutos }: { nome: string; link: string; area: 'adm' | 'erp'; validadeMinutos: number }) {
  const onde = area === 'adm' ? 'na área administrativa do Rino ERP' : 'no Rino ERP';
  const validade = validadeMinutos >= 60 ? `${validadeMinutos / 60} hora${validadeMinutos === 60 ? '' : 's'}` : `${validadeMinutos} minutos`;
  const conteudo = `
    <h1 style="margin:0 0 12px 0; font-family:Arial, Helvetica, sans-serif; font-size:22px; font-weight:700; color:#1a1d22;">
      Redefinir sua senha
    </h1>
    <p style="margin:0 0 24px 0; font-family:Arial, Helvetica, sans-serif; font-size:15px; line-height:22px; color:#4a5160;">
      Olá, ${escapar(nome.split(' ')[0])}! Recebemos uma solicitação para redefinir a senha da sua conta ${onde}.
      Clique no botão abaixo para escolher uma nova senha.
    </p>
    <table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 24px 0;">
      <tr>
        <td style="border-radius:10px; background-color:${COR_BOTAO};">
          <a href="${link}" target="_blank" style="display:inline-block; padding:14px 28px; font-family:Arial, Helvetica, sans-serif; font-size:15px; font-weight:700; color:#ffffff; text-decoration:none; border-radius:10px;">
            Redefinir minha senha
          </a>
        </td>
      </tr>
    </table>
    <p style="margin:0 0 8px 0; font-family:Arial, Helvetica, sans-serif; font-size:13px; line-height:20px; color:#8a919e;">
      Se o botão não funcionar, copie e cole este link no navegador:
    </p>
    <p style="margin:0 0 24px 0; font-family:Arial, Helvetica, sans-serif; font-size:13px; line-height:20px; word-break:break-all;">
      <a href="${link}" target="_blank" style="color:${COR_BOTAO};">${link}</a>
    </p>
    <p style="margin:0; font-family:Arial, Helvetica, sans-serif; font-size:13px; line-height:20px; color:#8a919e;">
      Este link expira em ${validade}. Se você não solicitou essa alteração, pode ignorar este e-mail — sua senha atual continua válida.
    </p>
  `;
  return layoutBase({ previa: 'Redefina sua senha do Rino ERP', conteudo });
}

/** Tabela "Endereço / Login / Senha" dos e-mails de boas-vindas (a senha em destaque, para digitar) */
function tabelaAcesso({ link, login, senha }: { link: string; login: string; senha: string }) {
  const rotulo = 'padding:12px 16px; background-color:#f7f8fa; font-family:Arial, Helvetica, sans-serif; font-size:13px; color:#8a919e; width:110px;';
  const valor = 'padding:12px 16px; font-family:Arial, Helvetica, sans-serif; font-size:14px; color:#1a1d22;';
  return `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 24px 0; border:1px solid #e2e5ea; border-radius:10px; overflow:hidden;">
      <tr>
        <td style="${rotulo}">Endereço</td>
        <td style="${valor} word-break:break-all;">${escapar(link)}</td>
      </tr>
      <tr>
        <td style="${rotulo}">Login</td>
        <td style="${valor}">${escapar(login)}</td>
      </tr>
      <tr>
        <td style="${rotulo}">Senha</td>
        <td style="padding:12px 16px; font-family:'Courier New', Courier, monospace; font-size:16px; font-weight:700; letter-spacing:2px; color:#1a1d22;">${escapar(senha)}</td>
      </tr>
    </table>`;
}

function botao(link: string, texto: string) {
  return `
    <table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 24px 0;">
      <tr>
        <td style="border-radius:10px; background-color:${COR_BOTAO};">
          <a href="${link}" target="_blank" style="display:inline-block; padding:14px 28px; font-family:Arial, Helvetica, sans-serif; font-size:15px; font-weight:700; color:#ffffff; text-decoration:none; border-radius:10px;">
            ${texto}
          </a>
        </td>
      </tr>
    </table>`;
}

const AVISO_TROCAR_SENHA = `
    <p style="margin:0; font-family:Arial, Helvetica, sans-serif; font-size:13px; line-height:20px; color:#8a919e;">
      Por segurança, troque esta senha depois do primeiro acesso: use “Esqueci minha senha” na tela de login para criar uma nova.
    </p>`;

/** Boas-vindas ao responsável pela empresa: endereço de acesso, login e a senha inicial gerada no cadastro */
export function modeloBoasVindas({ nome, empresa, usuario, senha, link }: { nome: string; empresa: string; usuario: string; senha: string; link: string }) {
  const conteudo = `
    <h1 style="margin:0 0 12px 0; font-family:Arial, Helvetica, sans-serif; font-size:22px; font-weight:700; color:#1a1d22;">
      Boas-vindas ao Rino ERP!
    </h1>
    <p style="margin:0 0 20px 0; font-family:Arial, Helvetica, sans-serif; font-size:15px; line-height:22px; color:#4a5160;">
      Olá, ${escapar(nome.split(' ')[0])}! O acesso da <strong>${escapar(empresa)}</strong> ao Rino ERP está pronto.
      Você é o administrador da empresa e poderá cadastrar os demais usuários.
    </p>
    ${tabelaAcesso({ link, login: usuario, senha })}
    ${botao(link, 'Acessar o Rino ERP')}
    ${AVISO_TROCAR_SENHA}
  `;
  return layoutBase({ previa: `O acesso da ${escapar(empresa)} ao Rino ERP está pronto`, conteudo });
}

/** Boas-vindas ao novo usuário da equipe (área /adm): endereço, login e a senha inicial gerada no cadastro */
export function modeloBoasVindasAdm({ nome, usuario, senha, link }: { nome: string; usuario: string; senha: string; link: string }) {
  const conteudo = `
    <h1 style="margin:0 0 12px 0; font-family:Arial, Helvetica, sans-serif; font-size:22px; font-weight:700; color:#1a1d22;">
      Boas-vindas à equipe do Rino ERP!
    </h1>
    <p style="margin:0 0 20px 0; font-family:Arial, Helvetica, sans-serif; font-size:15px; line-height:22px; color:#4a5160;">
      Olá, ${escapar(nome.split(' ')[0])}! Seu acesso à área administrativa do Rino ERP está pronto.
    </p>
    ${tabelaAcesso({ link, login: usuario, senha })}
    ${botao(link, 'Acessar a área administrativa')}
    ${AVISO_TROCAR_SENHA}
  `;
  return layoutBase({ previa: 'Seu acesso à área administrativa do Rino ERP está pronto', conteudo });
}

/** Envio do agendador de relatórios: a mensagem escrita no agendamento e a lista dos PDFs anexados */
export function modeloRelatoriosAgendados({ titulo, mensagem, relatorios, empresa }: { titulo: string; mensagem: string; relatorios: string[]; empresa: string }) {
  const paragrafos = mensagem
    .split(/\n{2,}/)
    .map((p) => `<p style="margin:0 0 14px 0; font-family:Arial, Helvetica, sans-serif; font-size:15px; line-height:22px; color:#4a5160;">${escapar(p).replace(/\n/g, '<br />')}</p>`)
    .join('');
  const lista = relatorios.map((r) => `<li style="margin:0 0 6px 0;">${escapar(r)}</li>`).join('');
  const conteudo = `
    <h1 style="margin:0 0 12px 0; font-family:Arial, Helvetica, sans-serif; font-size:22px; font-weight:700; color:#1a1d22;">
      ${escapar(titulo)}
    </h1>
    ${paragrafos}
    <p style="margin:0 0 8px 0; font-family:Arial, Helvetica, sans-serif; font-size:14px; font-weight:700; color:#1a1d22;">Relatórios em anexo (PDF):</p>
    <ul style="margin:0 0 20px 0; padding-left:20px; font-family:Arial, Helvetica, sans-serif; font-size:14px; line-height:20px; color:#4a5160;">${lista}</ul>
    <p style="margin:0; font-family:Arial, Helvetica, sans-serif; font-size:13px; line-height:20px; color:#8a919e;">
      Envio automático agendado no Rinocode ERP${empresa ? ` por ${escapar(empresa)}` : ''}. Para parar de receber, peça a quem agendou para pausar ou excluir o agendamento em Relatórios → Agendador de relatórios.
    </p>
  `;
  return layoutBase({ previa: `${relatorios.length} relatório(s) em anexo`, conteudo });
}
