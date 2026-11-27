import { CertificadoInvalido, lerCertificadoA1 as ler, pemDoCertificadoA1 as pem, type InfoCertificado, type Pem } from '@rinocode/fiscal';
import { requisicaoInvalida } from './erros.js';

/*
 * Certificado digital A1 na API: a leitura é do núcleo fiscal (@rinocode/fiscal); aqui o erro vira a resposta
 * 400 com o campo da tela (senha ou arquivo).
 */

export type { InfoCertificado };

const CAMPO: Record<CertificadoInvalido['motivo'], Record<string, string>> = {
  senha: { senha: 'Senha incorreta' },
  arquivo: { arquivo: 'Arquivo inválido' },
  sem_chave: { arquivo: 'Sem chave privada' },
  sem_certificado: { arquivo: 'Arquivo inválido' },
};

function traduzir<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof CertificadoInvalido) throw requisicaoInvalida(e.message, CAMPO[e.motivo]);
    throw e;
  }
}

export const lerCertificadoA1 = (pfx: Uint8Array, senha: string): InfoCertificado => traduzir(() => ler(pfx, senha));

/** Chave e certificados em PEM (assinatura e mTLS) */
export const pemDoCertificadoA1 = (pfx: Uint8Array, senha: string): Pem => traduzir(() => pem(pfx, senha));
