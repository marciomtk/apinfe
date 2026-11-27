/*
 * Erros do núcleo fiscal. Não dependem do servidor: quem usa o pacote traduz para a sua resposta
 * (a API transforma em ErroApi; o PDV instalado mostra na tela).
 */

export class ErroFiscal extends Error {
  readonly codigo: string;
  constructor(mensagem: string, codigo: string) {
    super(mensagem);
    this.name = new.target.name;
    this.codigo = codigo;
  }
}

/**
 * Falha de comunicação com o órgão (rede, tempo esgotado, erro interno sem motivo): não se sabe se ele
 * recebeu o documento. Na emissão, a próxima tentativa confere antes de reenviar.
 */
export class FalhaComunicacao extends ErroFiscal {
  constructor(mensagem: string) {
    super(mensagem, 'falha_comunicacao');
  }
}

/** O órgão recusou o certificado na conexão (401/403 sem corpo) */
export class CertificadoRecusado extends ErroFiscal {
  constructor(mensagem = 'O órgão recusou o certificado digital da empresa (confira se é o e-CNPJ A1 da empresa e se está válido)') {
    super(mensagem, 'certificado_recusado');
  }
}

export type MotivoCertificadoInvalido = 'senha' | 'arquivo' | 'sem_chave' | 'sem_certificado';

/** O arquivo do certificado A1 não abriu */
export class CertificadoInvalido extends ErroFiscal {
  readonly motivo: MotivoCertificadoInvalido;
  constructor(mensagem: string, motivo: MotivoCertificadoInvalido) {
    super(mensagem, 'certificado_invalido');
    this.motivo = motivo;
  }
}
