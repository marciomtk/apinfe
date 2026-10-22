import nodemailer, { type Transporter } from 'nodemailer';
import { env } from '../../config/env.js';

let transporte: Transporter | null = null;

function obterTransporte() {
  if (transporte) return transporte;
  if (!env.SMTP_HOST || !env.SMTP_USER || !env.SMTP_PASS) {
    throw new Error('E-mail não configurado: preencha SMTP_HOST, SMTP_USER e SMTP_PASS no .env');
  }
  // pool: mantém a conexão aberta e reaproveita entre envios (sem conectar/autenticar de novo a cada e-mail)
  transporte = nodemailer.createTransport({
    pool: true,
    maxConnections: 2,
    host: env.SMTP_HOST,
    port: env.SMTP_PORT,
    secure: env.SMTP_SECURE,
    auth: { user: env.SMTP_USER, pass: env.SMTP_PASS },
  });
  return transporte;
}

type Mensagem = { para: string; assunto: string; html: string; anexos?: { nome: string; conteudo: Buffer; tipo?: string }[] };

/** Mensagens "enviadas" no modo console (os testes leem daqui) */
export const emailsEmConsole: Mensagem[] = [];

/** Envia um e-mail transacional (remetente: SMTP_FROM, ou o próprio SMTP_USER) */
export async function enviarEmail(msg: Mensagem) {
  if (env.EMAIL_MODO === 'console') {
    emailsEmConsole.push(msg);
    const links = [...msg.html.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
    const anexos = msg.anexos?.length ? `\n  anexos: ${msg.anexos.map((a) => `${a.nome} (${a.conteudo.length} bytes)`).join(', ')}` : '';
    console.log(`[e-mail não enviado: EMAIL_MODO=console] para ${msg.para} — ${msg.assunto}${links.length ? `\n  link: ${links[0]}` : ''}${anexos}`);
    return;
  }
  await obterTransporte().sendMail({
    from: env.SMTP_FROM || env.SMTP_USER,
    to: msg.para,
    subject: msg.assunto,
    html: msg.html,
    attachments: msg.anexos?.map((a) => ({ filename: a.nome, content: a.conteudo, contentType: a.tipo ?? 'application/pdf' })),
  });
}

/**
 * Envia sem esperar o servidor de e-mail (a resposta da API não fica presa na conexão SMTP, que pode levar
 * vários segundos). Falha de envio fica só no log.
 */
export function enviarEmailEmSegundoPlano(msg: Mensagem, contexto: string) {
  enviarEmail(msg).catch((e) => console.error(`Falha ao enviar e-mail (${contexto}) para ${msg.para}:`, e));
}
