// API do Rino ERP: plataforma SaaS (/api/plataforma), ERP multi-tenant (/api) e emissão fiscal (legado).
import { env } from './config/env.js';
import { criarApp } from './app.js';
import { verificarIsolamento } from './db/contexto.js';
import { aquecerPool } from './db/conexao.js';
import { iniciarAgendador as agendarBeijaflor } from './modulos/plataforma/beijaflor/servico.js';
import { iniciarAgendadorRelatorios } from './modulos/erp/relatorios/agendamentos.js';
import { iniciarTransmissaoNfce } from './modulos/erp/nfce/emissao.js';

await verificarIsolamento();
await aquecerPool();
await agendarBeijaflor();
iniciarAgendadorRelatorios();
// NFC-e em contingência e emissões interrompidas: transmite a cada minuto (NFCE_SEGUNDO_PLANO=off desliga)
iniciarTransmissaoNfce();

// O módulo fiscal depende do certificado do .env; sem ele a API sobe só com o núcleo
let rotasFiscais;
if (process.env.FISCAL_DESATIVADO === 'true') console.log('Módulo fiscal desativado (FISCAL_DESATIVADO=true)');
else {
  try {
    const { criarRotasFiscais } = await import('./fiscal/rotas.js');
    rotasFiscais = await criarRotasFiscais();
  } catch (e) {
    console.warn(`Módulo fiscal não carregado: ${e instanceof Error ? e.message : e}`);
  }
}

criarApp({ rotasFiscais }).listen(env.PORT, (err?: Error) => {
  if (err) throw err; // ex.: porta em uso
  console.log(`API em http://localhost:${env.PORT}/api`);
});
