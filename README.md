# ImpactOS Softphone (protótipo)

Softphone próprio do ImpactOS. **Este é o esqueleto (passo 2a):** ainda **não faz a
ligação de verdade** (sem motor SIP). Ele prova o fluxo de integração com o CRM:
ao "ligar" ou "receber" aqui, o evento vai para o CRM, que casa com o lead pelo
telefone, registra a chamada no histórico e abre o screen-pop.

## Rodar

Precisa de Node.js instalado (Windows).

```
cd softphone
npm install
npm start
```

## Usar

1. No ImpactOS, vá em **Configurar → Softphone**, gere o token e copie.
2. No app, abra "Conexão com o CRM", cole o **Endereço do CRM**
   (`https://grandeimpacto.com.br`) e o **token**, e Salvar.
3. Digite um número de um lead que exista no CRM:
   - **Ligar** → simula uma ligação de saída. "Atender" e "Desligar" fecham o ciclo;
     a chamada aparece no histórico do lead.
   - **Simular recebida** → simula uma ligação de entrada; o **screen-pop** deve
     abrir no CRM (com a aba do ImpactOS aberta no navegador).

## Próximo passo (passo 2b): motor SIP real

A camada que fala com o CRM (`renderer.js` → `sendEvent`) já está pronta e não muda.
Falta plugar um **motor SIP** que registre no FalePaco (domínio + usuário + senha) e
cuide do áudio. Candidatos:

- **baresip** (open source): roda headless, tem interface de controle (ctrl_tcp) e
  emite eventos de chamada em JSON — o `main.js` o controlaria e, nos eventos reais
  (ringing/established/closed), chamaria o mesmo `sendEvent`.
- **PJSUA** (PJSIP): mesma ideia via CLI/telnet.
- **Linphone SDK**: mais integrado, mais pesado.

Decisão de licença: manter este app **open source** cumpre a GPL dos motores sem
licença comercial paga.
