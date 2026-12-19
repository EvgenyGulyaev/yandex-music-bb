# Яндекс Музыка для bb

Неофициальный мини-плеер в боковой панели bb. Десктопное приложение Яндекс Музыки можно закрыть. На каждое окно bb приходится один аудиоплеер. Музыка продолжает играть при сворачивании панели и переключении тредов.

**Без входа** можно искать треки и слушать доступные 30-секундные фрагменты. **С OAuth-токеном** доступны лайки, плейлисты и «Моя волна». Полные треки играют, если Яндекс возвращает для аккаунта обычный MP3-поток. Зашифрованные потоки не поддерживаются.

## Установка

Понадобятся bb 0.52 или новее и Node.js с npm. В корне локальной копии репозитория выполните следующие команды.

```bash
npm ci
bb plugin build
bb plugin install .
```

Нажмите звёздочку Яндекс Музыки внизу боковой панели. Введите название трека или исполнителя и выберите результат. В плеере можно поставить трек на паузу, перемотать, изменить громкость и раскрыть очередь.

Для входа откройте **bb → Plugins → Яндекс Музыка → OAuth-токен Яндекс Музыки**. Вставляйте токен только в это поле. bb хранит его на сервере в секретной настройке. Плагин не передаёт токен в интерфейс плеера или на CDN.

## Проверка изменений

В корне репозитория выполните следующие команды. Проверено на Node.js 24.

```bash
npm run typecheck
npm test
bb plugin build
bb plugin reload yandex-music
```

## Архитектура

| Файл | Назначение |
| --- | --- |
| `server.ts` | secret-настройка, Zod RPC-контракт, обработка ошибок |
| `yandex.ts` | адаптер `@dvxch/yandex-music@0.4.1`: поиск, лайки, плейлисты, Rotor, MP3 preview/full |
| `types.ts` | публичные DTO без секретов |
| `player.ts` | `HTMLAudioElement`, очередь, транспорт, защита от устаревших ответов |
| `app.tsx` | боковая панель и фоновое воспроизведение через `experimental_appOverlay` |
| `app.css` | компактная вёрстка под ширину сайдбара и высоту `50svh` |
| `components/ui/icon.tsx` | локальные SVG контролов из официального спрайта |
| `assets/icon.svg` | маска-звёздочка для `bb.branding.icon` и footer |
| `assets/logo-light.svg` | полный официальный favicon для `bb.branding.logo.light` |

### Источники иконок

- Полный favicon: <https://yastatic-net.ru/s3/music-frontend-static/music/v4.1840.0/favicon.svg> (официальный favicon с <https://music.yandex.ru/>).
- Контролы: <https://music.yandex.ru/icons/sprite.svg> — из спрайта извлечена только нужная геометрия `symbol` (`play_xs`, `pause_xs`, `previous_xs`, `next_xs`, `volume_xs`, `volumeOff_xs`, `like_xs`, `liked_xs`, `search_xs`, `playlist_xs`, `navigationMyVibe_xs`, `playQueue_xs`, `note_xs`, `arrowLeft_xs`, `arrowRight_xs`, `arrowDown_xs`, `close_xs`). Весь спрайт в репозиторий не включён.

### Проверка фрагмента без авторизации

```bash
node --input-type=module -e '
import { Client } from "@dvxch/yandex-music";
const info = (await new Client().tracksDownloadInfo("87491164", false, { antiAdParams: false }))
  .find((item) => item.codec === "mp3" && item.preview === true);
const url = await info.getDirectLink();
const response = await fetch(url, { headers: { Range: "bytes=0-4095" } });
console.log(response.status, response.headers.get("content-type"), response.headers.get("content-range"));
'
```

Для доступного фрагмента ожидается ответ `206 audio/mpeg` с диапазоном `0-4095/...`.

## Ограничения

- Панель показывает до 20 результатов поиска, 50 плейлистов и первые 100 треков из плейлиста или раздела «Лайки».
- Плагин использует неофициальный API. Доступность полных треков и «Моей волны» зависит от аккаунта и ответа Яндекса.
- Плагин не сохраняет треки на диск. Буферизацией управляет браузер.
