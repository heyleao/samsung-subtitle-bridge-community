# Rota Rápida no Mesmo Torrent

[Script de instalação](SETUP.pt-BR.md) | [Instalação manual](HOSTED.pt-BR.md) | [English](FAST-PATH.md)

Não precisa de configuração nova nem de reinstalar o addon. Atualize o servidor e mantenha o mesmo link de instalação.

## Ao Selecionar um Idioma

1. Se a legenda completa estiver no cache, ela será reutilizada.
2. Caso contrário, o addon identifica a faixa de texto indexada no MKV. Quando o idioma tem uma única faixa, procura um SRT/ASS separado no mesmo torrent.
3. Um SRT sem ambiguidade tem prioridade sobre ASS. O arquivo escolhido é baixado e convertido para SRT completo somente agora, não ao listar idiomas.
4. Sem correspondência segura, com falha de leitura ou texto inválido, o fluxo continua pela extração do MKV.

Somente o idioma selecionado é preparado. O Stremio original recebe o mesmo tipo de arquivo e link de legenda completa; não há prévia que cresça durante a reprodução.

## Quais Nomes Funcionam

Para o vídeo `Episode.S01E02.mkv`, exemplos aceitos são:

```text
Episode.S01E02.mkv
Episode.S01E02.pt-BR.srt
Subs/Episode.S01E02.eng.ass
Subtitles/Episode.S01E02/Spanish.srt
```

O nome-base do episódio e a pasta que o contém precisam corresponder exatamente. O idioma deve estar explícito, como `pt-BR`, `por`, `eng` ou `spa`; o idioma/região selecionado é respeitado. Alguns nomes de idiomas também são reconhecidos dentro da pasta específica de legendas. Arquivos sem idioma, de outro episódio/pasta, com formato não suportado ou caminho inseguro não são usados. O limite é 4 MiB por arquivo de texto.

Mais de um SRT equivalente, várias faixas embarcadas do mesmo idioma ou a seleção de faixas forçadas/apenas sinais/canções/comentários mantêm o caminho do MKV, sem adivinhar. O nome do arquivo é uma convenção de associação; não garante a qualidade da tradução nem a sincronização fornecida pelo autor do torrent.

## Limites e Conferência

- Nesta versão, a faixa de texto indexada no MKV continua necessária. A rota não cadastra idiomas presentes somente em arquivos separados.
- Se o torrent contém apenas o MKV, não existe SRT/ASS separado para acelerar.
- UTF-8 e UTF-16 com BOM são suportados. Texto inválido ou codificação não suportada volta ao MKV.
- O addon não guarda outra cópia permanente do SRT/ASS original. O SRT normalizado usa o cache existente; os pedaços temporários do motor torrent continuam com os mesmos limites e limpeza.
- Os metadados privados do último trabalho mostram `source: "sidecar"` ou `source: "mkv"`. `sidecarFallback: true` indica que houve tentativa no arquivo separado e retorno ao MKV. Não publique respostas de status autenticado nem links privados em chamados.
- O tempo ainda depende da origem. Container saudável, nome correspondente ou primeiro byte recebido não garantem legenda pronta em menos de dois minutos.

Para atualizar, fazer backup criptografado e voltar a uma imagem compatível, siga os guias Community. Não apague o cache, troque chaves ou reinstale o Stremio para ativar esta rota.
