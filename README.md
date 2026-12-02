# ImpactOS Softphone

Softphone próprio do ImpactOS: app de desktop (Electron) que liga de verdade via
SIP (motor **baresip**) e registra tudo no CRM (histórico do lead + screen-pop).

Arquitetura: o app Electron **sobe o baresip** como processo filho e o controla
pelo canal **ctrl_tcp** (JSON). Os eventos reais da ligação
(tocando / atendida / encerrada) viram chamadas ao `/api/phone/events` do CRM.
A conta SIP fica **só na máquina do usuário** (nunca vai para o repositório nem
para o servidor).

## Requisitos (dev)

- Node.js (Windows).
- [GitHub CLI](https://cli.github.com) logado (`gh auth login`) — usado para
  baixar o motor compilado no CI.

## Rodar (dev)

```
npm install
npm run engine:fetch   # baixa o baresip (motor) do último build do CI -> ./engine
npm start
```

> `engine/` não fica no repositório (é grande e por plataforma). Em dev você baixa
> com `engine:fetch`; no instalador final o motor vem embutido.

## Usar

1. No ImpactOS: **Configurar → Softphone**, gere o token e copie.
2. No app, em **Conexão com o CRM**, cole o endereço (`https://grandeimpacto.com.br`)
   e o token. Salvar.
3. Em **Conta SIP (FalePaco)**, preencha domínio + usuário + senha (os mesmos do
   MicroSIP). Salvar.
4. Clique **Conectar** — o indicador fica verde quando registra.
5. Ligar: digite o número e **Ligar**. Receber: o card verde aparece com
   **Atender / Recusar**. Toda ligação aparece no histórico do lead no CRM e, nas
   recebidas/em andamento, abre o screen-pop.

## Motor (baresip)

Compilado na nuvem pelo GitHub Actions
(`.github/workflows/build-engine-windows.yml`, MSYS2/UCRT64): produz o artifact
`baresip-windows` (baresip.exe + DLLs + sons). Build estático, com os módulos
`ctrl_tcp` (controle), `wasapi` (áudio), `g711`/`opus` (codecs) embutidos.

## Instalador (Windows)

O GitHub Actions gera o instalador (`.github/workflows/build-installer.yml`):
junta o app com o motor do ultimo build do `build-engine-windows` e produz
`ImpactOS-Softphone-Setup-X.Y.Z.exe` (artifact `ImpactOS-Softphone-Setup`).

- Rodar: aba **Actions -> build-installer -> Run workflow**, ou criar uma tag
  (`git tag v0.3.0 && git push --tags`).
- Instala por usuario (sem pedir administrador), cria atalho na area de trabalho
  e no menu Iniciar e abre o app no fim.
- Os dados (conta SIP, token, gravacoes) ficam em `%APPDATA%\impactos-softphone`,
  os mesmos do modo dev: instalar nao perde nada, e desinstalar nao apaga.
- Versao: `version` no package.json.
