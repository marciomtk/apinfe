// Teste 1: lê o certificado e consulta o status do serviço da SEFAZ (homologação).
// Usa o webservice de NF-e — serve para validar certificado, senha e conexão.
import NFeWizard from 'nfewizard-io';
import { carregarEnv, wizardConfig } from './config.js';

const env = carregarEnv();
const wizard = new NFeWizard();

await wizard.NFE_LoadEnvironment({ config: wizardConfig(env) });
console.log(`Certificado carregado. Consultando SEFAZ ${env.uf} (homologação)...`);

const retorno = await wizard.NFE_ConsultaStatusServico();
console.dir(retorno, { depth: null });
