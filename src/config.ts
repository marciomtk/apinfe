import 'dotenv/config';
import fs from 'node:fs';

const CODIGO_UF: Record<string, number> = {
  RO: 11, AC: 12, AM: 13, RR: 14, PA: 15, AP: 16, TO: 17,
  MA: 21, PI: 22, CE: 23, RN: 24, PB: 25, PE: 26, AL: 27, SE: 28, BA: 29,
  MG: 31, ES: 32, RJ: 33, SP: 35,
  PR: 41, SC: 42, RS: 43,
  MS: 50, MT: 51, GO: 52, DF: 53,
};

function obrigatorio(nome: string): string {
  const valor = process.env[nome]?.trim();
  if (!valor) throw new Error(`Variável ${nome} não preenchida no .env`);
  return valor;
}

function opcional(nome: string): string | undefined {
  return process.env[nome]?.trim() || undefined;
}

export function carregarEnv() {
  const uf = obrigatorio('UF').toUpperCase();
  const cUF = CODIGO_UF[uf];
  if (!cUF) throw new Error(`UF inválida: ${uf}`);

  // Ambiente de EMISSÃO: 1 = produção (notas com valor fiscal), 2 = homologação (padrão)
  const ambiente = Number(opcional('AMBIENTE') ?? 2);
  if (ambiente !== 1 && ambiente !== 2) throw new Error('AMBIENTE deve ser 1 (produção) ou 2 (homologação)');

  const certPath = obrigatorio('CERT_PATH');
  if (!fs.existsSync(certPath)) throw new Error(`Certificado não encontrado em ${certPath}`);

  return {
    certPath,
    certSenha: obrigatorio('CERT_SENHA'),
    ambiente: ambiente as 1 | 2,
    uf,
    cUF,
    cnpj: obrigatorio('CNPJ').replace(/\D/g, ''),
    ie: obrigatorio('IE').replace(/\D/g, ''),
    razaoSocial: obrigatorio('RAZAO_SOCIAL'),
    nomeFantasia: opcional('NOME_FANTASIA'),
    crt: Number(obrigatorio('CRT')),
    logradouro: obrigatorio('LOGRADOURO'),
    numero: obrigatorio('NUMERO'),
    bairro: obrigatorio('BAIRRO'),
    codMunicipio: Number(obrigatorio('COD_MUNICIPIO')),
    municipio: obrigatorio('MUNICIPIO'),
    cep: obrigatorio('CEP').replace(/\D/g, ''),
    fone: opcional('FONE')?.replace(/\D/g, ''),
    cscId: Number(opcional('CSC_ID') ?? 1),
    cscToken: opcional('CSC_TOKEN'),
    nfceSerie: opcional('NFCE_SERIE') ?? '1',
    nfceNumero: opcional('NFCE_NUMERO'),
    icmsAliquota: Number(opcional('ICMS_ALIQUOTA') ?? 18),
    contadorCnpj: opcional('CONTADOR_CNPJ')?.replace(/\D/g, ''),
    // Se o responsável técnico for informado, o schema exige os 4 campos
    respTec: opcional('RESP_TEC_CNPJ')
      ? {
          CNPJ: obrigatorio('RESP_TEC_CNPJ').replace(/\D/g, ''),
          xContato: obrigatorio('RESP_TEC_CONTATO'),
          email: obrigatorio('RESP_TEC_EMAIL'),
          fone: obrigatorio('RESP_TEC_FONE').replace(/\D/g, ''),
        }
      : undefined,
  };
}

export type Env = ReturnType<typeof carregarEnv>;

// Config comum ao nfewizard-io (NF-e) e ao @nfewizard/nfce. Emissão no AMBIENTE do .env;
// a Distribuição DF-e (notas recebidas) passa 1: é sempre produção.
export function wizardConfig(env: Env, ambiente: 1 | 2 = env.ambiente) {
  return {
    dfe: {
      armazenarXMLAutorizacao: true,
      pathXMLAutorizacao: 'tmp/Autorizacao',
      armazenarXMLRetorno: true,
      pathXMLRetorno: 'tmp/Retorno',
      armazenarXMLConsulta: true,
      pathXMLConsulta: 'tmp/Consulta',
      pathCertificado: env.certPath,
      senhaCertificado: env.certSenha,
      UF: env.uf,
      CPFCNPJ: env.cnpj,
    },
    nfe: {
      ambiente,
      versaoDF: '4.00',
      idCSC: env.cscId,
      tokenCSC: env.cscToken,
    },
    lib: {
      connection: { timeout: 30000 },
      log: { exibirLogNoConsole: false, armazenarLogs: true, pathLogs: 'tmp/Logs' },
      useOpenSSL: false,
      useForSchemaValidation: 'validateSchemaJsBased' as const,
    },
  };
}
