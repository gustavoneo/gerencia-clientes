# Gerencia Clientes · Renovação do token para UpLIST

Serviço independente na sua VPS com proxy BR. Não muda nem substitui o Sigma, FunPlay/Duplecast ou o relay do Railway. Não precisa de domínio nem porta pública: só faz chamadas de saída.

## O que já foi colocado no UpLIST

- Endereço exclusivo: `https://uplist.site/api/public/gerencia-token`.
- Proteção por `GERENCIA_RENEW_SECRET`, separada das outras chaves.
- O token novo é testado no fornecedor antes de substituir o token criptografado salvo em **Painel Owner → Configurações → Fornecedor de ativações**.
- Se a validação ou a gravação falhar, o token antigo fica intacto.
- Configurações mostram quando o token vence. O recebimento configurado não prova que o serviço da VPS já está instalado.
- Falhas de login, verificação, captura ou gravação são avisadas no ntfy quando o UpLIST está acessível e o ntfy aceita a mensagem. Se a VPS cair ou não conseguir alcançar o UpLIST, este serviço não consegue entregar o alerta: veja também o estado do serviço no Dokploy.

## Instalação no Dokploy, sem terminal

1. **Publique o UpLIST** para colocar o endereço novo no site. Salvar aqui na prévia não atualiza o site publicado.
2. Crie um serviço **Docker Compose** no seu Dokploy com nome **Gerencia Clientes**. Use os arquivos deste pacote como fonte do serviço (pelo mesmo meio de enviar código que você usa no Dokploy). O Compose precisa que `Dockerfile`, `package.json` e `gerencia-token-renewer.mjs` estejam na mesma pasta da fonte. Não cole só o Compose sem enviar os demais arquivos.
3. No ambiente privado do serviço, adicione:

| Nome | O que colocar |
|---|---|
| `UPLIST_RENEW_SECRET` | A mesma chave gerada no formulário do Lovable (`GERENCIA_RENEW_SECRET`). Não use a chave do Sigma nem a do Railway. |
| `GERENCIA_USER` | Seu usuário/e-mail do Gerencia Clientes. |
| `GERENCIA_PASS` | Sua senha do Gerencia Clientes. |
| `GERENCIA_PROXY_URL` | O mesmo proxy BR que já funciona na VPS, em formato URL, por exemplo `http://usuario:senha@host:porta`. Não coloque dados reais em chat. |

4. Faça **Deploy**. O volume `gerencia-profile` preserva o perfil privado do navegador entre reinícios. Não compartilhe esse volume com Sigma. Os dados de login ficam só nas variáveis privadas da VPS; o UpLIST recebe apenas o token novo.
5. Abra os **Logs** do serviço. A primeira conferência acontece cerca de 15 segundos após iniciar. Se o token salvo ainda tem mais de 36 horas de validade, aparece `token ok, vence em ...h` — é normal não fazer novo login imediatamente.
6. Em **Painel Owner → Configurações**, confira a data de vencimento e use **Testar conexão** após uma renovação. O log de sucesso da VPS é `token renovado, vence em ...`.

## Como roda

- Confere o token atual a cada **60 minutos**; o navegador só abre quando faltam **36 horas** para vencer (aproximadamente 5 dias e meio depois de emitir um token de 7 dias).
- A consulta do estado atual não devolve o token à VPS, só a data e a origem. Um token colado manualmente no UpLIST também muda a próxima renovação.
- Login com navegador visível em display virtual (Patchright + Xvfb) e perfil separado.
- Aguarda a verificação passiva da Cloudflare. Não resolve captcha, não clica na caixinha nem garante que um proxy passará pela Cloudflare.
- Captura o cabeçalho `Authorization: Bearer ...` de uma chamada autenticada à API do painel. Só aceita token emitido durante aquele login.
- Em falha, espera **6 horas** antes de nova tentativa; não entra em loop de login.
- Não altera pedidos, pagamentos, clientes, aparelhos ou playlists.

## Se quiser testar agora, antes de faltar 36h

Se o Dokploy oferecer console/exec no serviço, execute `node gerencia-token-renewer.mjs --once` com o serviço agendado temporariamente parado para não abrir dois navegadores no mesmo perfil. Esse comando força um login novo. Não execute na sua máquina local sem Xvfb/Chrome e as variáveis privadas.

Sem console, aguarde o período de renovação. Reiniciar o serviço sozinho não força login quando o token ainda está válido por mais de 36h.

## Diagnóstico

- `UpLIST respondeu 401`: as chaves não estão iguais. Use exatamente o mesmo valor salvo no Lovable em `GERENCIA_RENEW_SECRET` e no Dokploy em `UPLIST_RENEW_SECRET`.
- `UpLIST respondeu 404/503`: confira a publicação, o endereço e a chave cadastrada no UpLIST.
- `turnstile`: a Cloudflare pediu interação; entre manualmente no painel e cole um token novo no UpLIST. O serviço tentará de novo após 6h.
- `login`: confira usuário/senha na VPS.
- `sem_token`: a tela de login pode ter mudado ou a sessão não entrou. Envie o código de erro e um print sem senha/token, nunca credenciais.
- `fornecedor_recusou`: o UpLIST não confirmou acesso com o token novo. Confira a assinatura do fornecedor e o relay do Railway.
- `falha_ao_salvar` / `owner_indisponivel`: a gravação no UpLIST não concluiu; o token anterior permanece.
- Se o serviço estiver desligado ou sem internet, não há renovação automática. A atualização manual em Configurações continua disponível.

## Verificações desta entrega

Testes do UpLIST cobrem validação de segredo, validade de sete dias, rejeição de token antigo/expirando, validação no fornecedor antes de salvar, identificação de Owner, gravação criptografada e falhas preservando o token anterior. A rotina foi conferida quanto à sintaxe; login real e execução Docker na sua VPS dependem do deploy e não foram exercitados nesta entrega. Os seletores de login seguem os campos mostrados no seu print e podem precisar de ajuste se a página mudar.
