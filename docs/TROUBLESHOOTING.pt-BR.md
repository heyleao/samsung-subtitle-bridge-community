# Problemas Comuns do Community

[Início](README.pt-BR.md) | [English](TROUBLESHOOTING.md) | [Guia do script](SETUP.pt-BR.md)

## Falha no Preparo ou na Compilação

Para uma instalação gerenciada pelo script:

```sh
sudo python3 setup.py check
sudo python3 setup.py status
```

O script exige Linux ARM64/x86-64, Docker Engine/Compose local e Python 3.11+. Recusa Docker remoto, outras arquiteturas, conflitos de porta/rede, containers de outra instalação e dados manuais já existentes. O armazenamento precisa respeitar permissões Unix. Não use `chmod 777`, não substitua um container alheio e não remova o lock de um preparo em execução.

A compilação nativa pode levar vários minutos e exigir mais disco/RAM que o serviço em uso. Falha no build não é motivo para desativar tipos, auditoria de dependências ou verificação TLS. Preserve a imagem e os dados existentes; examine diagnósticos localmente.

## Não Consigo Instalar no Stremio

1. Confira se o serviço local está saudável. Isso ainda não comprova HTTPS funcionando.
2. Configure as [rotas HTTPS restritas](HOSTED.pt-BR.md#2-conectar-o-https). Os caminhos públicos `/health.json`, `/configure` e `/configure.js` devem retornar 404; não exponha o backend inteiro.
3. Em uma instalação pelo script, execute `sudo python3 setup.py check-https`. Ele confere o manifesto privado sem imprimir a chave.
4. Abra a página privada gerada no computador com Stremio. Apenas domínio/porta não é um manifesto. Não compartilhe essa página.

O `/configure` privado usa um código de convite separado do administrador e só deve ser acessado por uma rota administrativa privada. Não é a página de cadastro de um serviço público já lançado.

`client_not_allowed` indica que o endereço real da conexão do proxy não está autorizado. Libere somente o conector correto, não todos os clientes nem cabeçalhos encaminhados arbitrários. Para atualização manual de instalação criada pelo script, mantenha `COMPOSE_PROJECT_NAME=samsung-subtitles-community`, conforme o guia.

## Instalado no Computador, Ausente na TV

Use a mesma conta Stremio, sincronize os addons na TV e reabra o aplicativo/vídeo se a lista estiver antiga. Confira se a TV alcança o domínio HTTPS configurado com certificado confiável. Não altere o IP da TV: o motor Community não depende dele.

## Não Há Opções de Legenda

A origem precisa ser um MKV compatível e sem ambiguidade, com faixas de texto indexadas. Nome, tamanho e hash ajudam a identificar o arquivo exato; só o título não basta. A rota rápida SRT/ASS também exige uma faixa embarcada indexada utilizável nesta versão.

| Erro | Significado / ação |
| --- | --- |
| `exact_mkv_filename_required` | O player não informou o nome exato do MKV. Reinstalar não fornece a identificação que falta. |
| `ambiguous_source` / `source_fingerprint_mismatch` | Não foi possível confirmar a origem exata. Sem o hash do vídeo (TVs Samsung mandam só o nome do arquivo), vários torrents com o mesmo nome exato só são aceitos quando o provedor mostra o mesmo tamanho para todos e o arquivo real confere; encodes diferentes com o mesmo nome são recusados. Use uma fonte correspondente sem ambiguidade; o motor não adivinha outro episódio/remux. |
| `direct_subtitle_index_required` | Esse arquivo não tem índice direto utilizável. Outro arquivo pode ser compatível. |
| `reopen_episode_required` | Reabra o vídeo para renovar o contexto de um catálogo antigo. As faixas completas em cache continuam utilizáveis. |
| `queue_full` / `user_queue_full` / `rate_limited` | Aguarde o prazo indicado. Não contorne limites nem faça muitas seleções paralelas. |

## A Opção Aparece, mas Não Há Texto

Selecione a faixa **Completa** e teste durante uma fala; podem existir intervalos sem legenda. Uma extração nova pode levar minutos. Depois de pronta, selecionar **Nenhuma → idioma desejado** ou reabrir o vídeo pode limpar uma falha guardada pelo player. Isso não resolve qualquer erro e não existe buffer de legenda crescente ao vivo.

Somente faixas de texto são suportadas. PGS/VobSub em imagem, OCR e tradução não estão implementados; estilos, fontes e posicionamento ASS não são preservados no SRT. Relate falhas persistentes em vez de apagar os dados da TV ou mudar seu firmware.

## Primeira Extração Lenta ou Uso de Disco

Disponibilidade dos peers e leituras de rede costumam dominar o tempo inicial. A [rota rápida no mesmo torrent](FAST-PATH.pt-BR.md) pode usar um SRT/ASS separado sem ambiguidade; caso contrário, permanece a extração do MKV. Mais CPU não garante resultado em menos de dois minutos.

O Community usa um trabalhador, oito trabalhos no total contando o ativo e no máximo dois por instalação. Legendas completas ficam no cache de 256 MiB com validade móvel de 48 horas. Pedaços temporários têm limite separado de 2 GiB. Preserve `hosted-state`; nunca apague SQLite, cadastros ou permissões para liberar cache.

## Relatar com Segurança

Informe versões do addon/aplicativo, modelo da TV, idioma/formato se souber, ação, espera aproximada e código do erro. Separe instalação, opções ausentes e falta de texto. Não anexe manifesto/URL de legenda privada, chave, configuração, credenciais, vídeo, transcrição ou logs brutos de proxy/status. Confira imagens antes de enviar.
