# Monitor de disponibilidade F.I Invest

Consulta três endpoints públicos via HTTPS. Cada sonda tem limite de oito segundos e considera saudável uma resposta HTTP 2xx com JSON de até 1 KiB e `ok: true`. O monitor usa a validação TLS normal do Node e rejeita redirecionamentos.

| Serviço | Endpoint |
| --- | --- |
| Principal | `https://fiinvest.net/health` |
| Lado B | `https://ladob.fiinvest.net/health` |
| Painel de resgate | `https://fiinvest.net:8443/resgate-health` |

Uma primeira falha é confirmada por nova sonda após uma espera de 30 segundos. O monitor envia para `suporte@fiinvest.net` um alerta por serviço afetado e outro quando o serviço volta a responder. O Resend usa o mesmo endereço como remetente. Os registros mostram somente o serviço, o resultado e, quando disponível, o status HTTP.

## Teste local

Use Node.js 22 ou superior. A suíte usa respostas simuladas e um relógio de espera injetável.

```sh
node --test monitor.test.cjs
```

Use este comando para consultar os endpoints reais sem enviar e-mail ou gravar estado.

```sh
node monitor.cjs --check-only
```

O processo retorna status diferente de zero quando confirma a falha de um serviço.

## GitHub Actions

Use um repositório separado que contenha só estes arquivos. O workflow usa runners padrão Linux do GitHub e só executa a partir da branch padrão. Runners padrão são gratuitos em repositórios públicos. O código, as URLs de saúde, os resultados e o estado mínimo em cache podem ser visíveis publicamente. [Cobrança de GitHub Actions](https://docs.github.com/en/actions/concepts/billing-and-usage)

1. Em **Actions**, execute manualmente **Monitor de disponibilidade** com a opção `check-only`. Verifique que os três endpoints estão saudáveis.
2. Cadastre `RESEND_API_KEY` em **Settings → Secrets and variables → Actions → Secrets**. Use uma chave de envio e confirme que o domínio `fiinvest.net` está verificado no Resend.
3. Para testar o e-mail com o destinatário autorizado, execute manualmente `simulate-alert`. O assunto identifica a simulação e a execução não altera o estado do monitor.
4. Depois da validação, defina a variável de Actions `MONITOR_ENABLED` como `true`. O agendamento passa a executar nos minutos 02, 07, 12 e assim por diante até 57, em UTC.

A etapa de envio recebe a chave apenas quando há notificação pendente ou simulação manual. O monitor conserva o estado de saúde, o código HTTP e os metadados mínimos de deduplicação no cache do workflow. A gravação do evento pendente é verificada antes do envio. Todas as tentativas para o mesmo evento usam uma única chave de idempotência. [Idempotência do Resend](https://resend.com/docs/dashboard/emails/idempotency-keys)

## Limites

- O agendador pode atrasar ou descartar execuções. Em repositórios públicos, o GitHub desativa o agendamento após 60 dias sem atividade no repositório. [Agendamento no GitHub Actions](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule)
- O cache tem retenção e cotas e pode ser removido. A perda de estado durante uma falha pode repetir um alerta ou perder a notificação de recuperação. O Resend mantém as chaves de idempotência por 24 horas. [Cache do GitHub Actions](https://docs.github.com/en/actions/reference/workflows-and-actions/dependency-caching)
