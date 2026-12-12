# TesRadar Changelog

All notable changes to TesRadar, organized by date (newest first).

---

## 2026-12-12

- **fix(waze): Connection: close — fix за 300s hang в Vercel Fluid Compute** — `fetch()` с undici пази HTTP keep-alive socket отворен в connection pool след получен response → Node.js event loop не се изпразва → Vercel не изпраща response-а докато Lambda не тайм-аутне на 300s (дори когато fetch-ът завършва за <1s, потвърдено: `alerts=9` логнато, след 300s timeout). `Connection: close` хедър нарежда на undici да НЕ пази сокета в pool-а → event loop се изпразва → response се изпраща веднага.

- **fix(waze): fetch() + AbortController.abort() — окончателен fix за timeout при hang** — `node:https` с `req.destroy()` причинява `UV_HANDLE_CLOSING` assertion failure на Windows (libuv бъг), което корумпира timer queue-а и предотвратява `setTimeout` callbacks от изпълнение → функцията виси 30s+. Заменено с `fetch()` + `AbortController` — `controller.abort()` от `setTimeout` callback прекъсва ПРАВИЛНО fetch заявката и затваря сокета. Потвърдено с директен Node.js тест: успешен response 334ms, hang прекъсва след точно 8s с AbortError.

- **fix(waze): two-layer timeout — wall-clock setTimeout + socket req.setTimeout** — `req.destroy(error)` не задейства надеждно 'error' event в Node.js 24 при TCP hang (HTTP 202 headers получени но body зависва). Добавен wall-clock `setTimeout` callback, който ДИРЕКТНО извиква `reject()` без да разчита на event propagation. `done` флаг предотвратява двоен resolve/reject. Комбинацията осигурява прекъсване след 8s при ВСИЧКИ hang сценарии.

- **fix(waze): node:https socket-level timeout — окончателен fix за 300s hang** — `fetch()` + `AbortSignal` / `Promise.race` не прекъсват TCP-level hang в Vercel Node.js runtime (undici държи сокета отворен, setTimeout callbacks се defer-ват → 300s Vercel timeout → HTML error page вместо JSON). Заменено с `node:https` + `req.setTimeout()` — работи на libuv ниво, гарантирано прекъсва след 8 секунди независимо от runtime поведението. `vercel.json`: глобален maxDuration върнат на 300s (cron jobs), само `api/waze.ts` ограничен на 15s. Admin diagnostic бутон: добавена `r.ok` проверка преди `r.json()` за избягване на SyntaxError при 504/HTML отговор.

- **chore(cost): намаляване на Vercel разходи** — `maxDuration` намален: глобален 300s→60s, `/api/waze` 300s→15s (спестява Fluid CPU при hang). `playwright` преместен от `dependencies` → `devDependencies` (ползва се само в локален `waze-sync.mjs`, а не в API). `sharp` премахнат от `dependencies` (не се импортира никъде в кода).

## 2026-12-11

- **hotfix(waze): timeout guard за body четене — fix 504 от stall-нат response body** — `fetch()` resolve-ва при получени headers, не при пълен body. Ако teslanav.com изпрати headers но спре body stream-а → `wazeRes.json()` виси → 300s Vercel timeout → 504. Едно споделено `timeoutPromise` (8s AbortController) се използва за ДВЕТЕ awaits: `fetch()` и `wazeRes.json()`, така стall-нат body се прекъсва след 8 секунди.

- **hotfix(waze): fix Invalid URL crash в serverless runtime** — след смяната Edge→Serverless, `req.url` в Node.js е relative path (`/api/waze?bbox=...`). `new URL(relativeUrl)` хвърля `TypeError: Invalid URL` → API отговаряше с HTML error страница вместо JSON → SyntaxError на клиента → нито admin, нито публичната карта виждаха Waze маркери. Оправено: `new URL(req.url, 'http://localhost')`.

- **fix(waze): смяна от Edge → Serverless runtime — КОРЕННА ПРИЧИНА за липсващи Waze Live маркери** — `api/waze.ts` се изпълняваше като Vercel **Edge Function** (Cloudflare мрежа). teslanav.com блокира Cloudflare datacenter IP-та с HTTP 400/403 (потвърдено: 457 грешки в Vercel runtime logs за Dec 9). Desktop браузърите (admin) случайно попадаха на EU edge node без блок, Tesla (с различна мрежова маршрутизация) — на блокирани US/Cloudflare nodes. Решение: премахнат `export const config = { runtime: 'edge' }` → Serverless Node.js (AWS Lambda, стабилен IP). Добавени `Referer`/`Origin: teslanav.com` хедъри + минимален bbox 0.05° (~5km) за избягване на degenerate bbox.

- **fix(markers): Waze Live маркери вече не се скриват от cron dedup** — `mergeWazeEvents()` dedup-ваше live `waze:` events срещу ВСИЧКИ non-waze: events в store-а, включително cron-синкнатите Waze events (UUID ID, `source: 'waze-api'`). Тъй като cron и live events са от СЪЩИЯ Waze API и са на СЪЩИТЕ координати (100м), live маркерите бяха масово блокирани. Admin показваше и двата типа (без dedup), публичният сайт показваше само 1. Оправено: dedup само срещу истински user reports (`source !== 'waze-api'`). Cron events на СЪЩОТО място се заменят от live events.

- **fix(markers): live Waze маркери вече не изчезват при bbox refetch** — `eventStore.fetch()` вече запазва `waze:`-prefixed events при замяна на store-а с нови server данни. Race condition: `fetchWaze()` и `fetch()` вървяха конкурентно — ако `/api/waze` отговореше пръв, `mergeWazeEvents` добавяше live маркери, после `fetch()` ги изтриваше при replace. Маркерите липсваха до следващия 20s waze interval. Оправено с explicit preserve на съществуващите `waze:` events.

- **fix(markers): намален stale threshold 90s → 30s** — нови маркери (добавени в Redis от admin или cron) вече се появяват в Tesla до 30 секунди вместо до 90. Server-side GET cache намален от 20s → 10s за допълнително намаляване на закъснението.

## 2026-12-10

- **feat(report): бутонът КАМЕРА разделен на 2 — Мобилна (🎥) и Статична (📷)** — `ReportModal` вече показва двата бутона наредени вертикално в дясната колона с пропорция 1:3 (мобилна е по-голяма). Добавен нов тип `mobile_camera` навсякъде: API types, TTL (135мин), VALID_TYPES, frontend types, alertEngine threshold (600м), AlertToast цвят, i18n за 7 езика.

## 2026-12-09 (4)

- **fix(ui): брояч МАРКЕРИ показва само видимите в viewport маркери** — `FloatingStatsCard` вече брои events само в текущия map viewport вместо всички в store-а. Преди: `eventStore.fetch()` използва GPS-guard разширен bbox (±2km около GPS), зареждайки events извън visible area → брояча показваше 25 но на картата се виждаше само 1. Сега брояча се обновява при `moveend`/`zoomend` и съвпада с това, което потребителят вижда.

## 2026-12-09 (3)

- **fix(waze): не изчиствай Waze маркери при upstream грешка** — `fetchWaze()` в `EventMarkerLayer` вече пропуска `mergeWazeEvents()` когато `/api/waze` върне `_status` (teslanav.com 400/5xx). Преди: временна грешка от teslanav.com изчистваше всички Waze маркери от картата. Сега: при грешка старите маркери остават до следващия успешен fetch.

- **fix(waze): bbox clamp до 2° за предотвратяване на teslanav.com 400** — `api/waze.ts` вече ограничава bbox-а до максимум 2×2 градуса (~200км) преди изпращане към teslanav.com. При наклонена MapLibre карта (pitch ≥ 45°) `getBounds()` може да върне bbox покриващ 10+ km хоризонт → teslanav.com/Waze отхвърля с HTTP 400. С clamp-а bbox остава в разумни граници.

- **debug(waze): логиране на URL-а изпратен към teslanav.com** — `[waze] proxy <url>` в Vercel logs за диагностициране на бъдещи 400 грешки.

## 2026-12-09 (2)

- **fix(alerts): маркерите вече не изчезват при получена нотификация** — `EventMarkerLayer` разширява fetch bbox с `GPS_GUARD_DEG = 0.009° (~1 000м)` около GPS позицията при всеки fetch. Преди: при зумиране новият bbox не включваше маркера на 450м → `eventStore.fetch()` го изтриваше → иконата изчезваше точно след нотификацията. Сега fetch-ът винаги покрива поне 1 000м около водача (по-голямо от максималния праг 800м за traffic).

- **fix(alerts): 4-минутен cooldown срещу GPS jitter re-trigger** — добавена `_alertCooldowns` карта в `alertEngine.ts`. GPS jitter можеше да накара позицията да трепти около прага и да задейства звука многократно в рамките на 300м. Вече всеки маркер може да генерира алерт най-много веднъж на 4 минути.

- **feat(waze): +N потвърждения badge от Waze nThumbsUp** — `api/waze.ts` вече предава `nThumbsUp` от Waze в `confirms` полето. Лилавите Waze маркери показват синьото кръгче с брой потвърждения идентично на teslanav.com стила.

## 2026-12-09

- **fix(waze): смяна на upstream от Waze директно → teslanav.com** — Waze блокира Vercel, Cloudflare и AWS datacenter IP-та с 403. teslanav.com е публичен proxy с non-datacenter IP, връща идентичен `{alerts:[...]}` формат. `api/waze.ts` вече вика `https://teslanav.com/api/waze?left=&right=&bottom=&top=` вместо `www.waze.com/live-map/api/georss`. Целият parsing код е непроменен. Cloudflare Worker от `tesradar-waze.workers.dev` вече не е нужен.

- **feat(waze): изключване на JAM/traffic от Waze proxy** — `api/waze.ts` вече не преобразува `JAM` алерти — `_mapType('JAM')` връща `null` и те се пропускат. Tesla навигацията разполага с Waze трафик данни директно; дублирането е ненужно. Останалите типове (police, accident, hazard, construction) се запазват.

- **feat(admin): 🟣 Waze Live бутон в админ картата** — нов toggle бутон горе вдясно на картата (`AdminApp.tsx`). При активиране прави fetch към `/api/waze` с bbox-а на текущия изглед и рисува лилави маркери (read-only, без delete/edit) за всички Waze алерти в зоната. Маркерите са ephemeral — не се записват в Redis и се изчистват при изключване на toggle-а. Показва улица и час в popup-а.

- **feat(waze): live Waze алерти в реално време** — нов `api/waze.ts` Vercel serverless proxy към официалния Waze georss endpoint. Данните се обновяват на **30 секунди** (вместо стария cron). Работи навсякъде (не само предефинирани градове). In-memory 60s cache — **без Redis, нулева допълнителна цена**. `eventStore.mergeWazeEvents()` заменя старите Waze маркери с нови при всеки poll, dedup-ва срещу user-репортнати. Поддържани типове: полиция, катастрофа, опасност, задръстване, затворен път. Zoom < 10 → fetch не се прави (твърде голям bbox).

- **feat(events): Waze-style +N badge на иконките на маркерите за брой потвърждения** — при наличие на поне едно потвърждение, горе вдясно на иконката на маркера се появява синьо кръгче с `+N` (бял текст, бяла рамка, сянка) — идентично на Waze стила на аватара. При наличие на отричания se запазва червен `✗N` pill. Badge-ът се обновява в реално време при confirm/deny без рестарт на маркера (`EventMarkerLayer.tsx`).

- **feat(events): брой потвърждения в информационния панел за маркери** — при натискане на маркер по пътя (полиция, катастрофа, опасност и т.н.) панелът вече показва `👍 N потвърждения` когато поне един потребител е потвърдил маркера с палец нагоре. Информацията е видима винаги (не само в режим гласуване при proximity engine) — `EventPanel.tsx`.

## 2026-12-08

- **fix(gps): по-точна локация на аватара при Tesla Model Y 2023 и MCU3** — две поправки в `useUserPosition.ts`: (1) `maximumAge` намален от 5 000 → 1 000 ms — при 120 км/ч 5-секундна кеширана позиция изостава с ~167 м; (2) добавен accuracy guard: ако вече имаме GPS фикс ≤ 30 м и пристигне нов фикс > 50 м (cellular/WiFi позициониране вместо GPS хардуер), той се игнорира — предотвратява скок на аватара с 50–500 м при network positioning на MCU3.

## 2026-12-06 (3)

- **fix(ev): зарядни станции от съседни страни вече не се показват в Франция** — коренна причина: (1) `tesla.ts` и `overpass.ts` хардкодваха `country: 'BG'` за всички страни, вместо реалния ISO код; (2) bbox-ът на Франция географски покрива части от Белгия, Нидерландия и Германия — при вземане на данните за Франция се включваха и техни станции. Поправките: `tesla.ts` и `overpass.ts` приемат `country` параметър и го записват в NormalizedStation; `sync-stations.ts` подава правилния код на всяка страна; `api/ev/stations` приема `?country=XX` и филтрира строго по ISO код; `evStore.ts` включва `country=XX` в заявките. Забележка: Tesla/OSM станции с `country: 'BG'` в Redis (записани преди поправката) ще се обновят при следващото Sunday cron; OCM станции са с правилни кодове и работят веднага.

## 2026-12-06 (2)

- **fix(events): маркерът вече не се появява повторно след докладване "няма го"** — след натискане на 👎, ID-то на маркера се добавя в `_deniedIds` (Set) за целия сесия. Логиката, която при DENY_THRESHOLD > 1 или `permanent` маркери връщаше маркера от сървъра, е премахната. Периодичният 2-минутен refetch сега филтрира `_deniedIds` и никога не връща вече отречени маркери (`eventStore.ts`).

- **feat(map): автоматично рецентриране след 10 сек ръчно мърдане на картата** — след края на ръчен drag (dragend), стартира 10-секунден таймер. Ако потребителят не докосне картата отново, картата плавно се връща върху GPS позицията и Follow режимът се активира автоматично. Таймерът се нулира при touchstart/mousedown/dragstart — т.е. всяка нова интеракция прекъсва обратното броене (`MapShell.tsx`).

## 2026-12-06

- **fix(france): камери и зарядни станции вече се зареждат в Франция** — коренна причина: Франция има ~11 000 статични камери; пълният JSON payload (~1 MB) при всяко зареждане на страницата претоварваше Tesla браузъра (timeout / OOM при парсване). Поправката: (1) `api/cameras` приема нов опционален `bbox` параметър — сървърът филтрира камерите по viewport и връща само видимите (обикновено ~20–100 за дадена зона), с капак 6 000 за safety net; (2) `cameraStore` е пренаписан по модела на `evStore` — зарежда камери за текущия viewport вместо за цялата страна наведнъж, обединява резултатите при панорамиране (merge by id), кешира в localStorage (cap 4 000, TTL 24h); (3) `CameraMarkerLayer` вика `cameraStore.fetch(viewport)` при mount и при всеки `moveend`/`zoomend` (само при zoom ≥ 10).

## 2026-12-05

- **feat(events): cross-source дедупликация на маркери (100 м)** — всички нови доклади (потребителски и admin/Waze) се проверяват срещу всички съществуващи маркери от всички източници. Ако вече има маркер от същия тип на разстояние < 100 м, новият доклад се отхвърля и клиентът получава съществуващия маркер (`duplicate: true`). Преди: само Waze sync имаше pre-check (80 м, само срещу Waze маркери). Сега: единна 100 м граница за всички източници — `api/events/index.ts`, `api/admin/events.ts`, `waze-api-sync.mjs`. Константата `DEDUP_RADIUS_M = 100` е дефинирана в `api/_lib/events/types.ts`.

- **feat(gta): rank-up поп-ъп нотификация** — когато потребителят достигне нов GTA ранг (CIVILIAN → DRIVER → LIEUTENANT → CAPTAIN → VICE LORD), се появява централен поп-ъп с: новото ранг-ниво в цвят на ранга (с glow ефект), оставащите XP до следващия ранг (или "Maximum rank achieved" при VICE LORD). Попъпът се появява само в GTA режим, auto-dismiss след 12s, tap за затваряне. Детекцията е след потвърждение от сървъра (не оптимистично) — изключва false rank-up при cap-нати XP.

---

## 2026-11-29

- **feat(admin): одобряване на събитие и имейл нотификация по държава** — нов workflow в Admin панела: (1) "Одобри" бутон за всяко събитие (toggle); (2) след одобряване се появява "📧 Уведоми" бутон, който изпраща еднократен имейл до всички регистрирани потребители от същата страна (определена чрез Nominatim reverse geocode на lat/lng). Имейлът е на BG/EN спрямо страната на потребителя, съдържа линк към картата и unsubscribe линк. Квота: максимум 20 имейла/ден за meetup нотификации (отделно от drip лимита от 70/ден), tracked в Redis `email:meetup-notify:{date}`. Нов API endpoint `POST /api/admin/meetup-notify` (изисква ADMIN_SECRET). Нови полета `approved` и `notified` в meetup store.

## 2026-11-28 (3)

- **feat(settings): избор на звук за полицейско предупреждение** — нов toggle в Settings: "Полицейски сигнал: Сирена" / "Полицейски сигнал: Радар". Сирената (по подразбиране) е непроменена — 3-секундна триъгълна вълна 600↔1200 Hz. Новата "Радар" опция свири два кратки тройни сигнала (880→1100→1320 Hz, ~350ms всеки, 400ms раздалечени) при преминаване в 200m зона — по-дискретен, радар-детектор стил. Настройката се пази в localStorage.

## 2026-11-28 (2)

- **feat(map): автоматичен зум според скоростта** — при активен follow режим зумът се адаптира към скоростта: 0-20 km/h → zoom 16 (граждански), 20-50 km/h → zoom 15, 50-90 km/h → zoom 14, 90-120 km/h → zoom 13.5, 130+ km/h → zoom 13. Преходите са плавни (EMA α=0.04 в rAF loop-а, ~1.5 сек за пълен преход). При ръчен зум (pinch/бутони) автоматичният зум се пауза за 30 секунди.

## 2026-11-28

- **fix(nav): TurnInstruction панелът преместен надясно и нагоре** — координати (76,108) → (72,130) за изравняване с Full Quality / Standard Edition бутоните в GTA режим.
- **fix(gta): XP toast нотификации позиционирани под Wanted Level панела** — преместени от fixed bottom-right в top-center HUD колоната като Row 4 след WantedLevelIndicator. Анимацията е `translateY(-8px)` вместо `translateX(60px)`.
- **fix(events): timeLine текст нечетим в GTA режим при светла тема** — добавена `isGta` проверка: `(isDark || isGta)` вместо само `isDark`. GTA режимът форсира тъмен glass фон (`--glass-bg: rgba(8,13,32,0.95)`) независимо от React темата.
- **fix(nav): Rating/Support/GTA/Lock бутони се виждат по време на навигация** — премахнато `!routeActive &&` условие от FloatingTitleCard.
- **feat(sections): X бутон за затваряне на ActiveView панела** — добавен `dismissSession()` в `sectionStore` и ✕ бутон в `ActiveView` горе вдясно.
- **feat(settings): превключвател за изключване на средна скорост в отсечка** — нов toggle "Средна скорост в отсечка" в Settings панела; `avgSpeedSections` в `settingsStore` (default: on); `sectionEngine` стартира/спира реактивно при промяна.
- **fix(sections): алгоритъм за средна скорост оправен** — 4 корекции: (1) `DEVIATION_M` 50→150 за криволичещи магистрали; (2) `enteredAt` се изчислява напред `distToStart/speedMs` секунди за точен старт на таймера; (3) threshold за mid-section detection 1.4→1.6 за дълги отсечки; (4) при изход се добавя `distToEnd/speedMs` за проектиране до точното преминаване на крайната камера.

## 2026-11-26

- **fix(markers): полицейски и event маркери фиксирани на географските им локации** — маркерите вече не се движат при въртене на картата и не се появяват във вода (Варненско езеро). Коренна причина: `position:relative` inline стил на outer wrapper-а overwrite-ваше MapLibre's `position:absolute`, слагайки маркерите в document flow вместо да се transform-ират абсолютно. Премахнат `position:relative` от outer div-овете в `makePoliceElement` и `makeElement`. Добавени `rotationAlignment: 'viewport'` и `pitchAlignment: 'viewport'` на Marker constructor-а.
- **feat(dock): Engine Simulator и Route бутони в GTA6 стил** — в GTA6 режим двата бутона вземат Vice City неон третиране: тъмен фон `rgba(4,7,20,0.65)`, пълен неон outline (cyan `#00D9FF` idle, magenta `#F329A7` за активен Route, engine accent цветовете запазени). Пулсиращ `filter:brightness` анимация на активен Engine и активен Route. Tesla flat режим: без анимация.

## 2026-11-25

- **feat(gta): GTA VI Mode пуснат в production (tesradar.tech)** — премахнати всички `isPreviewEnvironment` ограничения. GTA VI Edition бутонът в FloatingTitleCard, GTAHud overlay-ят и "GTA VI Mode Info" бутонът в Settings вече работят на живо за всички потребители.
- **feat(dock): Report бутон — Neon Outline в GTA6 режим** — тъмен фон, `2px solid #F329A7` magenta border, Orbitron шрифт, пулсиращ glow animation (`report-neon-pulse`, 2s). Tesla flat mode: статичен glow без анимация.
- **feat(gta): автоматичен Rate панел на 10-то активиране на GTA6** — `localStorage` ключ `tesradar:gtaActivations` брои включванията; на точно 10-то отваряне Vice City styled Rate панелът изскача след 1.8 сек.
- **feat(rating): Vice City Edition оценка в GTA6 режим** — `Rate TesRadar` панелът вече показва Vice City styled UI когато GTA6 режимът е активен: тъмен фон `rgba(4,7,20,0.98)`, лилав border с glow, GTA VI badge, gradient заглавие "Rate Vice City Edition", purple→magenta submit бутон. Оценките се пазят в отделни Redis ключове (`rating:gta6:sum/count`) и не се смесват с общите TesRadar оценки. Имейл нотификацията съдържа subject с "GTA VI · Vice City Edition" и лилав HTML badge. GET `/api/rating?mode=gta6` връща само GTA6 статистиките.

---

## 2026-11-24

- **feat(gta): GTA VI Mode onboarding панел** — при първа активация на GTA6 режима се показва full-screen Vice City styled панел с обяснение на 4-те основни функции: Wanted Level (★★★★★ police proximity), Driver XP (level up от CIVILIAN до VICE LORD), City Activity (live брой събития) и GTA Avatar (еволюира с ранга). Вижда се само веднъж (localStorage `tesradar:gtaOnboarded`). Достъпен повторно чрез нов бутон "GTA VI Mode Info" в Settings панела (само на preview env).
- **fix(markers): маркерите и аватарът стоят точно на географските си локации** — MapLibre пише `element.style.transform = translate(...)` директно върху предадения елемент, което overwrite-ваше CSS класа `.marker-scale-wrap { transform: scale(S) }`. Добавен outer wrapper за всички маркери (EventMarker, Camera, Section, EV станции, EV клъстери, SavedPlaces, Route) — MapLibre anchor-ва и translate-ва outer-а; CSS scale се прилага на inner div-а, без конфликт. `updateStationElement` и `updateClusterElement` вече намират inner елемента чрез `querySelector('.ev-station-inner')` / `querySelector('.ev-cluster-inner')`. HeadingAvatar не е MapLibre маркер — ползва `style.left/top`, без промяна.
- **feat(avatar): стандартен аватар сменен с PNG** — червената SVG стрелка в standard mode е заменена с `tesradar_gta6_avatar_54x54.png` (нов файл `public/avatar-std.png`). GTA6 аватарът (rank-based SVG) остава непроменен.
- **feat(markers): vote badge на всеки event маркер** — малка пилюла залепена за горния десен ъгъл на иконата показва брой потвърждения (`✓N` зелено) и/или отхвърляния (`✗N` червено). Скрита при 0/0. Обновява се live след confirm/deny без пре-рендерване на маркера. Admin POST `/api/admin/events` вече приема `confirms` поле за import от Waze (`nComments`).
- **feat(xp): LV ниво в XP badge** — `LV{level}` се показва до XP броя в Driver XP бадж-а в GTA HUD.
- **feat(gta): tap на GTA аватар → rank tooltip** — показва ранг (CIVILIAN → VICE LORD), XP, следващ ранг и нужни точки. Автоматично изчезва след 4 сек.
- **feat(admin): mode статистики в Users панел** — за всеки потребител се вижда кой режим използва (Standard/GTA6) с брой сесии и дата. Обща разпределителна статистика горе в таблото.

---

## 2026-11-21

- **chore(gta): GTA VI режимът скрит на production — само preview** — бутонът 🎮 и целият GTAHud са изцяло скрити на `tesradar.tech`. Видими само в preview URL (`tesla-waze-4-git-main-*.vercel.app`). При зареждане на production GTA режимът се изключва принудително (localStorage чисти се). Нов флаг `isPreviewEnvironment` в `src/lib/browser.ts`.

- **feat(xp): Driver XP точкова система с класация** — нова система за точки, изцяло безплатна (Redis Sorted Set). Награди: репорт +50, потвърждение/отхвърляне +10, дневен бонус +20. Дневни лимити срещу злоупотреба. 30 нива (Lv1–30). Класация топ 50 (кеш 5 мин). XP бадж в горния център на GTA HUD (кликване → класация); City Activity преместен до него. Нови файлове: `api/_lib/db/xpDb.ts`, `api/xp/award.ts`, `api/xp/me.ts`, `api/xp/leaderboard.ts`, `src/features/xp/xpStore.ts`, `src/features/xp/XPPanel.tsx`. Нови Redis заявки: 2–5/ден/потребител — в рамките на free tier.
- **feat(gta): GTA VI Vice City styled event alerts** — `AlertToast` вече показва Vice City HUD стил при активен GTA режим: тъмен фон `rgba(8,13,32,0.97)`, неонов border и glow в цвета на типа на събитието (полиция=синьо, катастрофа=червено, опасност/строеж=жълто, камера=лилаво, трафик=оранжево). Tesla версията: без transform анимация (compositor-safe). Браузър версия: slide-down анимация. Нови API заявки: 0. — **Phase 3 Improved Event Alerts ✓**
- **fix(avatar): премахнати цветни ореоли около аватара** — картата е бистра около стрелката; само самата стрелка и сянката й остават.
- **fix(avatar): аватарът стои на GPS локацията при ръчно местене на картата** — след ръчно панване картата остава на новата позиция и аватарът се мести с нея (проектиране на GPS координатите на екрана). Премахнато автоматично центриране след dragend. GPS tick вече не преактивира follow mode — единственото връщане е чрез бутона за локация (ляво горе).

---

## 2026-11-20 (4)

- **feat(gta): Vice City visual polish** — Vice City Edition лого (заменя стандартното в GTA режим); sunset vignette по краищата на картата (лилаво/магента/оранжево); десния панел с бутоните изключен по дефолт в GTA режим; целия GTA режим само на английски (auto-force EN при активиране); City Activity панела и Full/Lite бутона преместени нагоре (top-right, под Events card); EVENTS бутон преоцветен с Vice City градиент.

---

## 2026-11-20 (3)

- **feat: GTA VI Vice City Mode — Phase 1+2** — нов визуален режим, трансформиращ TesRadar в Vice City HUD. Превключва се с бутон 🎮 (долу вляво). Всички промени са скопирани под `[data-gta]`, стандартният режим остава непроменен. Компоненти: `gtaModeStore` (localStorage pub/sub), `GTAHud` (toggle + WantedLevel 5-звезден индикатор от police events + GPS + City Activity панел), `gta-mode.css` (Vice City палитра: #080D20/#8B42FF/#F329A7/#00D9FF), `.map-tiles-gta` CSS filter на map canvas (invert+hue-rotate 210°). Full/Lite качество за Tesla производителност. Нови API заявки: 0.

---

## 2026-11-20 (2)

- **feat: tilt бутони преместени долу вдясно** — tilt up/down бутоните са преместени от левия стрип в долния десен ъгъл (`bottom: 80, right: 12`), с по-малък размер (44×44 px вместо 63×63 px).
- **fix: премахнат гласов асистент от бутон ДОКЛАДВАЙ** — `openVoiceAssistantForReport()` повече не се извиква при натискане на бутона. Премахнат и субтекста „или кажи камера тук" от бутона. В ReportModal премахнати: voice confirmation панел, voice listening индикатор и цялата `reportVoiceStore` логика.
- **fix: картата стартира на текущата GPS локация** — при зареждане на апп-а картата вече се центрира на реалната позиция на потребителя, а не на София (столицата по подразбиране). Два механизма: (1) ако `getCurrentPosition` е върнало кеширана позиция преди React ефектите да са регистрирали слушатели, тя се прилага веднага при инициализацията на картата; (2) при първия GPS fix (дори паркирана кола, 0 km/h), картата задължително скача до реалната локация. Преди това при паркиран автомобил < 30 km/h не се извършваше ре-центриране.

---

## 2026-11-19

- **feat: 20 нови отсечки за средна скорост (bgtoll.bg)** — добавени в `sections.ts` от официалния списък на БГ Тол. Нови: Крушовица↔Вакарел (А1), Чирпан↔Памукчии, Загоре↔Полско пъдарево, Полско пъдарево↔Кабиле, Кабиле↔Воденичане (А1 изток), яз.Дяково↔Дяково + Долна Градешница↔Сандански (А3 Струма), Моравица↔Омуртаг (І-4), Шипка↔Крън (І-5), Ихтиман↔Мирово (нов Път І-8). Координати изчислени с линейна интерполация между потвърдени km-точки. Общо ~100 отсечки в BG.

---

## 2026-11-18

- **fix: полицейска сирена по-силна** — gain увеличен от 0.22 → 0.38 (peak sustain), за да се чува по-ясно в движещ се автомобил.
- **debug: аудио + GPS + алерт диагностики в TeslaDebugPanel** — при отваряне на `tesradar.tech/?teslaDebug=1` се вижда: аудио отключено ли е, muted ли, AudioContext.state, GPS статус/позиция/heading, брой заредени events и полицейски маркери. Два теcт бутона: `UNLOCK + BEEP` и `SIREN TEST`. Помага за диагностика на "спряха нотификациите".
- **fix: информационният банер при полиция е изместен 20vh на юг** — `translateY(20vh)` добавен към контейнера на EventPanel (бутони "Потвърждавам" / "Вече го няма"), за да е по-ниско на екрана на Tesla.

---

## 2026-11-17

- **fix: черни петна при висок наклон на картата** — три паралелни подобрения в MapShell: (1) `maxTileCacheSize: 600` — стандартният кеш е само ~35 тайлове, при 60° pitch хоризонтът изисква многократно повече; (2) `maxParallelImageRequests: 32` — двойно повече едновременни tile заявки за по-бързо запълване при въртене; (3) background layer `#888888` — незаредените тайлове показват сив цвят вместо черни петна.

---

## 2026-11-16

- **fix: полицейска сирена Вариант C** — triangle wave (по-мека тембрално от sawtooth), fade-in 0.9s (gain 0.001→0.22) + sustain + fade-out 0.3s, 3.0s общо. По-плавно начало и по-дълго предупреждение без стряскане на шофьора.

---

## 2026-11-15 (3)

- **feat: Tilt Up / Tilt Down бутони** — два нови бутона в левия панел между Zoom Out и Vehicle Profile, за наклон на картата от 0° (отгоре) до 60° (3D перспектива) на стъпки от 15°. Настройката се запазва в localStorage. SVG икони: трапецовидна перспективна решетка (tilt up) и плоска решетка (tilt down). Бутоните стават прозрачни при достигане на лимита.

---

## 2026-11-15 (2)

- **fix: нова сирена с плавно начало** — заменена рязката sawtooth сирена с версия с fade-in 0.6s (gain 0.001→0.22) + sustain + fade-out 0.3s. Звукът нараства плавно без да стряска, 2.5s общо. 500м сигналът снижен от 880Hz на 600Hz.

---

## 2026-11-15

- **feat: прогрес бар на маршрута** — `TripSummaryBanner` показва тънка лента в дъното на навигационния панел (синьо→зелено градиент) с малка бяла стрелка-аватар на ръба на запълването, която се движи с прогреса. Full-bleed дизайн чрез negative margins — размерите и позицията на панела непроменени.
- **i18n: навигационен панел превод** — `TripSummaryBanner` надписите "пристигане", "оставащо", "разстояние", "батерия" вече се превеждат според избраната страна/език. Добавени ключове `route.distance` и `route.battery` за всички 7 езика (bg, en, sv, fi, nl, de, fr). `fmtDuration` използва `routePanel.hours`/`mins` вместо хардкодни `ч`/`м`.
- **feat: Waze-style police officer icon** — Нова SVG икона за полиция: оранжев пръстен, бял separator, синьо кръгче, илюстриран полицай с каска, лице, жетон и значка.

---

## 2026-11-14

- **Fix: зарядни станции BG изчезнали** — Overpass sync cron е изпращал всичките 14 паралелни заявки (7 държави × tesla+osm) към един и същи endpoint, причинявайки rate-limit → нулеви резултати. Решение: 4 вълни по 2 държави, всяка заявка насочена към различен mirror (api.de / kumi.systems / private.coffee), OCM/Fines вървят паралелно на фона. Добавено детайлно логване на грешки по провайдър.
- **Fix: `/api/online` crash** — `void redis.hset()` е хвърлял unhandled rejection при недостъпен Redis → process exit 128. Поправено с `.catch()` handler.
- **API meta**: Добавен `fines` провайдър в `/api/ev/stations` meta отговора за по-добра диагностика.

---

## 2026-11-13 (3)

- **Намалени информационни панели с 20%** — `StationPanel`, `EventPanel`, `MeetupDetail`: ширина (~400→320px, ~480→384px, ~420→336px maxWidth), padding, font sizes, button sizes намалени с ~20%

---

## 2026-11-13 (2)

- **Fix: PIN имейл попада в Junk** — добавен HTML вариант на имейла (table layout, inline CSS) за по-добра доставяемост; добавен `X-Entity-Ref-ID` header (предотвратява threading/дедупликация на множество PIN имейли); добавен `reply_to`; PIN премахнат от Subject (spam signal); добавен footer "Ако не си се регистрирал..." (сигнал за transactional имейл)

---

## 2026-11-13 (1)

- **Fix: обратен завой при навигация — Картата се върти** — два бъга: (1) direction guard ползваше `smoothedBearingRef` вместо GPS heading при обръщане; след обратен завой `smoothedBearingRef = 0°` (стара посока) и snap bearing = 0° → diff = 0° → без flip → картата не се завърташе; оправено: при GPS heading, отклонен > 120° от smooth bearing, се ползва GPS heading като reference → flip тригерира; (2) direction guard при flip връщаше snap позицията (по маршрута) → аватарът се движеше назад по маршрута; оправено: при flip се връща GPS позицията на шофьора

---

## 2026-11-12 (3)

- **Fix: режим Картата се върти при навигация** — два проблема: (1) при зареждане на маршрут `fitBounds` нулираше bearing на 0° (north-up) и при повторно включване на follow се прескачаше директно на course-up bearing без анимация; оправено с `_drTransBear` при re-enable на follow (същата анимация като при смяна на режима от настройките); (2) `touchZoomRotate` беше активен и двупалечното въртене на Tesla touchscreen можеше временно да смени bearing; изключен с `disableRotation()`

---

## 2026-11-12 (2)

- **Fix: грешно разстояние до следващ завой** — формулата `steps.slice(newStep + 1)` показваше разстоянието до СЛЕДВАЩИЯ завой след целевия (off-by-one); при достигане на завой показваше ~1км вместо ~0м. Оправено на `steps.slice(newStep)`
- **Настройка: праг за отклонение 80м → 100м** — `DEVIATION_THRESHOLD_M` увеличен до 100м за по-малко false reroutes при GPS jitter

---

## 2026-11-12 (1)

- **Fix: аудио — auto-resume на спрян AudioContext** — Chrome спира AudioContext при неактивност; всички звукови методи (beep, siren, uiBeep, confirmBeep) вече автоматично го възобновяват. Engine Builder preview: добавен `resume()` преди playback (AudioContext след `await` стартира suspended)
- **Fix: рерутинг при отклонение от маршрут** — два бъга: (1) trigger-ът използваше флаг-преход `!_state.deviated → deviated` — веднъж setnat на true, никога не тригерира отново; заменен с директна проверка `deviated && !_isRerouting` (cooldown throttle остава); (2) `_isRerouting` оставаше `true` при AbortError, блокирайки всички бъдещи рерутинги
- **Fix: задължителен избор на държава при регистрация** — поле Country * с validation message при непопълнено

---

## 2026-11-09 (9)

- **Fix: teslanav zones + config sort** — Sofia-SE: 30% E (lon→23.5110); Blagoevgrad: върната; Sofia-NE: премахната; Yambol-Sliven: преместена в BG wide секция; `police-scan-config.json` wazeApiCities + teslanavCities сортирани по държава (BG→NL→DE→BE→FR); tnl-dusseldorf коригиран в DE секция

---

## 2026-11-09 (8)

- **Fix: teslanav coverage zones (2 промени)** — Sofia-SE: 30% E (lon 23.4150→23.5110); Blagoevgrad (Sofia-C): премахната зона

---

## 2026-11-09 (7)

- **Fix: teslanav coverage zones (5 adjustments + 1 нова зона)** — Sofia-NW: 150% N (lat 42.7400→43.0700); Varna-W: 30% W (lon 27.7000→27.5800); Sofia-SW: 100% W (lon 23.1340→22.8140); A2-Vitinya: 30% N (lat 42.8300→42.8840); нова зона Yambol-Sliven (42.5856, 26.4163, wide) покриваща Ямбол + Сливен

---

## 2026-11-09 (6)

- **Fix: teslanav coverage zones (3 adjustments)** — Varna-W: 30% west (lon 27.8200→27.7000); Sofia-SW: 30% west (lon 23.2300→23.1340); Sofia-C renamed to Blagoevgrad (coordinates unchanged)

---

## 2026-11-09 (5)

- **Feat: admin map — Teslanav coverage overlay** — "🛰 Teslanav покритие" toggle button on the map view draws color-coded dashed rectangles for all 49 teslanav scan points (BG red, NL orange, DE amber, BE blue); size reflects drag pattern (standard/wide/priority); tooltip shows city name on hover

---

## 2026-11-09 (4)

- **Fix: admin Users tab scroll (take 2)** — replace flex column scroll container with plain block div; flex children with `min-height: auto` were preventing the container from constraining its height, so overflow never triggered

---

## 2026-11-09 (3)

- **Fix: admin Users tab — Invalid Date** — `createdAt` is stored in Redis as a Unix ms timestamp string; use `new Date(Number(createdAt))` instead of `new Date(createdAt)` to parse it correctly
- **Fix: admin Users tab — scroll** — content area flex item was missing `minHeight: 0`; without it the flex item grows to fit all content instead of scrolling; adding it allows all users to be visible via scroll

---

## 2026-11-09 (2)

- **Config: police sync update** — `police-scan-config.json` v2026-11-09: Brussels removed from Waze API cities (now covered by teslanav); Stara Zagora added (prop); Blagoevgrad added to teslanavCities (prop); `waze-api-sync.mjs` CITIES updated accordingly (brussels → stara-zagora, budget stays 13 × 720 = 9 360 req/мес)

---

## 2026-11-09

- **Fix: admin Users tab scroll** — outer div now uses `height: '100vh'` instead of `minHeight: 0`; all registered users are now visible when scrolling down (matches VoiceLogView pattern)
- **Feat: "Other" country text input** — when a user selects "🌍 Other" in the registration form, a text field appears below the country grid to enter a custom country name; the entered value is stored in Redis instead of the code "OTHER"

---

## 2026-11-08 (4)

- **Feat: admin panel — Users tab** — new "👥 Потребители" tab between Карта and Гласови; shows a country breakdown dashboard (total + per-country counts + percentages) and a sortable table of all registered users (name, email, Tesla model, country, registration date); backed by new `GET /api/admin/users` endpoint that reads the Redis `users` hash

---

## 2026-11-08 (3)

- **Fix: police markers not appearing on static map** — `EventMarkerLayer` now polls every 2 minutes regardless of map movement; previously events only refreshed on `moveend` so a parked car never received new cron-posted markers

---

## 2026-11-08 (2)

- **Fix: manual map drag on desktop browsers** — added `mousedown`/`mouseup` handlers on the map container (mirrors `touchstart`/`touchend`). Without this, the rAF dead-reckoning loop calls `jumpTo()` before `dragstart` fires, which calls MapLibre's internal `stop()` and kills the drag gesture. Desktop map is now pannable with mouse.

---

## 2026-11-08

- **Fix: admin email notifications** — `sendAdminNotification()` се извиква с `await` ПРЕДИ `res.json()` (Vercel прекратява функцията веднага след отговора; fire-and-forget не работи в serverless)
- **UX: country бутони в един ред** — grid `repeat(6, 1fr)`, намален font/padding за да се събират BG/NL/BE/DE/FR/Other в 420px card без wrap
- **Feat: Tesla model поле** — върнато в регистрационната форма
- **Feat: Other country** — добавен 6-ти бутон "🌍 Other" за потребители извън основните държави

---

## 2026-11-06 (3)

- **Feat: Forgot PIN flow** — "Forgot PIN?" button on login screen → email input → `/api/auth/resend-pin` generates new PIN and re-sends it; always returns 200 (no email enumeration); new `api/auth/resend-pin.ts` endpoint

---

## 2026-11-06 (2)

- **UX: LoginGate — logo, red branding, English** — replaced emoji with `/logo_icon.svg`; orange `#f97316` → red `#DA0708` (from logo); subtitle → "Navigate smart"; all UI text translated to English
- **API: register — admin email notification** — `api/auth/register.ts` now sends a fire-and-forget email to `teodorstavrov@gmail.com` on every new user registration (name, email, Tesla model, timestamp)
- **API: register/login** — all error messages translated to English

---

## 2026-11-06

- **Feat: PIN login gate за всички потребители** — `LoginGate.tsx`: full-screen overlay преди картата; регистрация (Иmе + Имейл + Tesla модел) → PIN изпратен по имейл чрез Resend; вход с имейл + PIN; PIN се помни в localStorage за автоматичен вход следващия път
- **API: `/api/auth/register`** — генерира 6-цифрен PIN, записва потребителя в Redis (`user:{email}` + hash `users`), изпраща имейл с PIN
- **API: `/api/auth/login`** — верифицира имейл + PIN срещу Redis; 401 при грешни credentials
- **Storage**: потребителски имейли в **Upstash Redis** (hash `users`); Resend само изпраща, не съхранява

---

## 2026-11-05 (2)

- **Waze API: Paris премахнат** — 14→13 града (9 360 req/мес, резерв +640); `waze-api-sync.mjs` + `police-scan-config.json` обновени
- **TeslaNAV: 40 нови града добавени** — BG (13 × 1ч + 6 × 2ч A2 Hemus), BE (11 × 24ч), DE (9 × 2ч), FR Paris (prop, 2ч); общо 51 teslanav записа; `police-scan-config.json` обновен с teslanavCities секция
- **Artifact обновен** — Paris преместен от Waze в teslanav (prop), всички нови 40 teslanav града добавени в таблицата

---

## 2026-11-05

- **UX: Експорт/Импорт бутони премахнати от Admin Panel** — `AdminApp.tsx`: секцията с ⬇ Експорт и ⬆ Импорт на служебни маркери (под VisitorStatsPanel) е скрита; функциите остават в кода за евентуална бъдеща употреба
- **Feat: Велико Търново добавен към Waze API сканиране** — 14-ти град (BG, pri2, 1ч, ttl:135мин); `waze-api-sync.mjs` + `police-scan-config.json` обновени; бюджет 9360→10080 req/мес (резерв −80 — надвишава лимита с 80 req)

---

## 2026-11-04

- **UX: Задръстване и Строителство премахнати от „Добави маркер"** — `AdminApp.tsx`: типовете `traffic` и `construction` вече не се показват в секцията за добавяне на маркери в Admin Panel; останали: Полиция, Катастрофа, Опасност, Камера
- **UX: „Пътни събития" секция скрита от Admin Panel sidebar** — `AdminApp.tsx`: `EventsListPanel` (списък с 277+ маркери) премахнат от лявото меню; намалява шума, маркерите на картата се запазват
- **Feat: авто-центриране при ≥ 30 km/h** — `MapShell.tsx`: при всеки GPS тик, ако follow mode е изключен (ръчно преместена карта) и скоростта е ≥ 30 km/h, follow se включва автоматично; под 30 km/h (паркиране/маневриране) картата остава неподвижна
- **Fix: Waze API sync fetch timeout** — `waze-api-sync.mjs`: добавен 15-секунден AbortController timeout за всяка fetch заявка; предотвратява висене при бавна мрежа/таймаут на openwebninja.com и последващ kill от Task Scheduler; `waze-api-sync-task.xml`: ExecutionTimeLimit 5→15 мин

## 2026-11-01 (5)
- **Feat: NL скан 24ч → 12ч + TTL 1500→750 мин** — добавен `run-nl.bat` (standalone NL run в 16:00); `register-tasks.bat` регистрира нова задача `TesRadar-TeslaNavSync-NL` (16:00 daily); заедно с chain-a (04:00) дава 12-часова честота за Нидерландия; `sync.mjs`: NL TTL 25ч → 750 мин (12ч30м = 12ч + 30 мин буфер)

## 2026-11-01 (4)
- **Fix: permanent маркери защитени от eviction (MAX_EVENTS)** — `redisStore.ts`: при достигане на лимит 500 се изтрива само най-старият НЕ-permanent маркер; admin маркери (BE/NL/DE с 25ч TTL) вече не могат да бъдат изместени преди изтичане на TTL-а им
- **Fix: оцветяване на playwright маркери в оранжево** — `AdminApp.tsx`: `source === 'playwright'` → оранжев кръг (беше само зелен за waze-api и червен за останалите)

## 2026-11-01 (3)
- **Feat: Burgas добавен към Waze API сканиране** — 13-ти град (BG, pri3, 1ч); бюджет 8640→9360 req/мес (резерв 640); обновени `police-scan-config.json` + `waze-api-sync.mjs`
- **Fix: начален zoom 13 за всички държави** — всички 7 държави зареждат на zoom 13

## 2026-11-01 (2)
- **Feat: auto-recenter само при > 30 km/h** — `MapShell.tsx`: 5-секундният таймер за auto-recenter вече активира follow mode само ако скоростта е ≥ 30 km/h; при паркиране или бавно движение картата остава там, където потребителят я е оставил
- **Chore: Lyon → Hannover в Waze API сканиране** — `police-scan-config.json` + `waze-api-sync.mjs`: Lyon (FR) заменен с Hannover (DE, pri2, 1ч); 12 Waze API града остават
- **Chore: BG Playwright scan 1ч → 2ч** — `police-scan-config.json`: bg-whole scanIntervalHours 1→2

## 2026-11-01
- **Feat: Tesla Lock Sound бутон преместен до Support the Project** — Bell иконата премахната от левия вертикален панел и добавена в горната лява лента (`FloatingTitleCard`) до ♥ бутона
- **Fix: начален zoom 15 за всички държави** — BG/SE/FI/NL/BE: 16→15, FR: 14→15; всички 7 държави вече зареждат на еднакъв zoom 15
- **UX: GPS аватар намален с 10%** — `ICON_SIZE` 76→68px

## 2026-10-31 (9)
- **Chore: премахнат Stockholm от Waze API сканиране** — 12 града остават (8 640 req/мес, резерв 1 360); обновен `police-scan-config.json` и `waze-api-sync.mjs`

## 2026-10-31 (8)
- **Feat: /api/notify + имейл нотификация при 9500 Waze API req** — нов Vercel endpoint `api/notify.ts` изпраща имейл чрез Resend (изисква `RESEND_API_KEY` env var + верифициран домейн tesradar.tech в Resend); `waze-sync.mjs` вика endpoint-а без парола при >= 9500 req/месец; брояч в `waze-api-usage.json` (gitignored)

## 2026-10-31 (7)
- **Feat: waze-api-sync.mjs** — нов локален скрипт за Waze API PRO; сканира 13 града (Sofia, Amsterdam, Varna, Paris, Berlin, Munich, Plovdiv, Rotterdam, Hamburg, Brussels, Frankfurt, Stockholm, Lyon) на всеки 1ч; POST-ва с `source: 'waze-api'`; дубликати се пропускат (DEDUP 80м); `waze-api-sync.bat` + `waze-api-sync-task.xml` за Task Scheduler; всичко gitignored

## 2026-10-31 (6)
- **Feat: цветни badges за полицейски маркери в админ панела** — зелен кръг за Waze API репорти (`source: 'waze-api'`), червен кръг за Playwright репорти (`source: 'playwright'`); добавено `source` поле в `RoadEvent` тип; `api/admin/events.ts` записва source при POST; `src/admin/AdminApp.tsx` оцветява маркерите и popup-а по source; `waze-sync.mjs` изпраща `source: 'playwright'` при POST (локален файл, gitignored)

## 2026-10-31 (5)
- **Chore: police-sync план — Waze API PRO конфигурация** — активиран Waze API PRO (10 000 req/мес); `waze-sync-task.xml` интервал PT2H → PT1H (BG Playwright scan 2ч → 1ч); `waze-sync.mjs` CITIES масив разширен до 28 БГ града за по-добри nearest-city етикети; ново `police-scan-config.json` с пълния план: 13 Waze API града (Sofia, Amsterdam, Varna, Paris, Berlin, Munich, Plovdiv, Rotterdam, Hamburg, Brussels, Frankfurt, Stockholm, Lyon — 9 360 req/мес) + 18 Playwright/teslanav града

## 2026-10-31 (4)
- **Fix: камери и EV станции не се показват за Франция** — `api/cameras/index.ts` SUPPORTED set не включваше `'FR'` → 400 грешка при заявка за FR камери; добавено `'FR'` в set-а; EV станции: sync-stations cron не е пускан от deploy-а на France → ще се тригерне ръчен sync

## 2026-10-31 (3)
- **Fix: неизбегнати апострофи във Френски i18n низове** — 22 Френски string literals съдържаха неexcaped апострофи вътре в single-quoted strings (`l'itinéraire`, `d'événement`, `aujourd'hui` и др.), причиняващи Vite/rolldown parse error при build. Всички коригирани с `\'` escape — commits `8880b49`, `779de21`

## 2026-10-31 (2)
- **Feat: добавяне на Франция** — пълна интеграция на France като нова държава: CountryCode `FR`, COUNTRIES + COUNTRY_LIST (след BG), FRANCE_BBOX + FRANCE_WEST/EAST_BBOX, 14 radar tronçon секции (A2 Valenciennes, A16 Boulogne, A25 Lille, A7 Chanas, A48 Voreppe, A51 Saint-Cannat, A71 Clermont), `fr` locale в i18n (всички ключове преведени), Lang type + VALID_LANGS, TTS `fr-FR` (TurnInstruction, alertEngine, VoiceAssistant), maneuver.ts (MODIFIER_VOICE, MODIFIER_DISPLAY, fr roundabout/arrive/depart/exit), routeStore.ts offline+service съобщения, MeetupList+MeetupDetail LANG_LOCALE, admin COUNTRY_FLAGS+countryFromCoords+LANG_FLAG, ai-ask knowledge base (SUPPORTED COUNTRIES, LANGUAGES, rate-limit, French detectLang), events/index.ts France bbox check, sync-cameras FR-1..FR-4 региони + FR в MULTI_REGION_COUNTRIES, sync-stations.ts паралелен fetch за France (Tesla+OCM west/east+OSM), vercel.json — изтрити 17 Norway NO-* cron записа, добавени FR-1..FR-4 cron; SEO: title, meta, hreflang fr-FR, og:locale fr_FR, JSON-LD areaServed+inLanguage, FAQ 2 нови FR въпроса, manifest.json, French keywords

## 2026-10-31
- **Feat: премахване на Норвегия изцяло** — изтрити всички следи от Norway: country config (NO от CountryCode, COUNTRIES, COUNTRY_LIST), NorwayBetaBanner компонент, норвежки locale блок от i18n (~280 реда), sections_no.ts (10 ATK секции), NORWAY_BBOX, 17 NO lat-band региони от sync-cameras, NO от sync-stations, Norway от ai-ask knowledge base, всички no: езикови записи (TTS, route, alerts), SEO (title, meta, keywords, hreflang, JSON-LD, FAQ) — commit `25b6b44`

## 2026-10-30
- **Feat: автоматичен нощен/дневен режим по GPS и залез/изгрев** — заменен фиксираният праг 07:00–19:00 с NOAA алгоритъм за изчисляване на реален изгрев/залез по GPS координати и часова зона на устройството; фолбек към фиксирани часове докато GPS не е активен; интервалът за проверка намален от 1 час на 1 минута за бързо превключване
- **Feat: авто-центриране след ръчно местене на картата** — 5 секунди след последното докосване картата автоматично се върща към GPS позицията (само ако е активна навигация); нов `touchstart` анулира таймера при ново докосване
- **Feat: Leipzig + Dresden добавени към police sync Германия** — 7 → 9 града; двата града са в A9/A14 и A4 коридорите в Саксония

## 2026-10-29b
- **Feat: всички двигатели +15% maxRpm** — вдигнати горните обороти на Sport V8 (до 5980), Muscle V8 (до 5405), AMG S63 (до 7130), Bentley W12 (до 6785); idle RPM непроменени
- **Feat: voice VAD noise rejection + 3s silence auto-stop** — честотен анализ само в speech band (300–4000 Hz); 3 consecutive frames (~240ms) за потвърждение на реч преди да се брои за активна команда; silence timeout вдигнат на 3s; по-висок SILENCE_THRESHOLD (14 Tesla / 18 desktop)

## 2026-10-29
- **Fix: fines (Finland) station markers yellow** — changed `source === 'fines'` color from `#0ea5e9` (blue) to `#FACC15` (yellow), letter F remains

## 2026-10-24b
- **Fix: map drag and pinch zoom work in Tesla browser (v2)** — the previous fix waited for MapLibre's `dragstart` event to cancel the rAF, but `dragstart` fires only AFTER the gesture threshold is crossed; during the recognition window (touchstart → first threshold-crossing touchmove), the rAF fires `jumpTo()` every ~16ms, each call invokes `stop()` internally which kills `DragPanHandler`/`TouchZoomRotateHandler` before the gesture is recognized — so `dragstart` never fired; new fix: listen to raw `touchstart` on the map container (capture phase) and cancel the rAF immediately when a finger touches the screen; resume on `touchend`/`touchcancel` only if `followStore.isFollowing()` is still true (a drag sets it false via the existing `dragstart` handler before `touchend` fires)

## 2026-10-24
- **Feat: 2 нови немски града в police sync** — добавени Stuttgart и Dortmund към `waze-police-sync/sync.mjs` (DE: 5 → 7 града)
- **UX: Norway/Sweden/Finland преместени в дъното на country picker** — нов ред: BG, NL, BE, DE, NO, SE, FI

## 2026-10-23
- **Fix: map drag and pinch zoom now work in Tesla browser** — `map.jumpTo()` (called 60fps by the dead-reckoning rAF loop) internally calls `stop()`, which under certain conditions calls `handlers.stop()` — killing any active drag or pinch-zoom gesture handler; fix: (1) added `if (map.isMoving()) { reschedule; return }` guard inside the rAF frame — skips `jumpTo` entirely while a user gesture is active; (2) added `dragstart` listener that immediately cancels the pending rAF via `cancelAnimationFrame` so no `stop()` fires after the user starts dragging; result: panning and pinch-to-zoom work without the rAF interfering

## 2026-10-20-b
- **Fix: zoom buttons now instant** — `zoomIn(1)` / `zoomOut(1)` replaced with `zoomIn({duration:0})` / `zoomOut({duration:0})`; the dead-reckoning rAF loop calls `map.jumpTo()` every ~16ms which internally calls `stop()`, cancelling any running zoom animation after only ~0.05 units of progress; instant zoom applies the full ±1 step atomically before the next rAF frame

## 2026-10-20
- **Feat: Dead-reckoning smooth navigation — 60fps map movement** — replaced the 1Hz `easeTo(duration:0)` GPS-tick approach (which caused 1-second visible jumps) with a `requestAnimationFrame` dead-reckoning loop; architecture: GPS callback now only updates module-level state (`_drLat`, `_drLng`, `_drHeading`, `_drSpeedMs`, `_drTs`, `_drBearPrev`, `_drBearTs`); a rAF loop runs at native display framerate and calls `map.jumpTo()` every ~16ms with position predicted from `speed × elapsed_time × cos/sin(heading)`; `map.jumpTo()` does not fire `dragstart` so the follow-mode guard (`beginProgrammaticMove`) is no longer needed; bearing interpolation (`lerpBearing`, 300ms blend) eliminates heading snaps at GPS tick boundaries; mode-switch transitions: course-up → north-up uses `easeTo(450ms)` then resumes rAF; north-up → course-up interpolates from current bearing (0°) to course heading over 450ms; follow re-enable immediately resumes rAF from last dead-reckoned state; result: map pans and rotates with butter-smooth 60fps motion during navigation with no sharp cuts

## 2026-10-19
- **Style: GPS avatar reskinned — Tesla red mirror-chrome** — arrow recoloured to match the "Докладвай" button (`#e31937`); mirror/metallic 3D effect achieved with a 6-stop alternating gradient (near-white at tip → bright red → Tesla red → lighter "horizon reflection" band → dark shadow → very dark base), a diagonal gloss overlay (upper-left light source shine fading to transparent), a bright white hot-spot specular at the very tip, a dark-red 3D extrusion depth polygon (shifted +1.5px right/down), and a red-tinted drop shadow; ambient ring updated to red
- **Feat: "Картата се върти" (course-up / rotating-map) navigation re-implemented from scratch** — complete rebuild after the October 18 removal; architecture: (1) `src/lib/bearingUtils.ts` — pure math module (`normalizeBearing`, `bearingDiff`, `lerpBearing`, `courseUpMapBearing`), zero DOM/MapLibre dependencies, covered by 22 unit tests; (2) `settingsStore` — added `HeadingMode = 'north-up' | 'course-up'` type, `headingMode` field (default `'north-up'`), `setHeadingMode()` method, persisted in localStorage; (3) i18n — added `controls.courseUp` / `controls.northUp` keys to all 7 language blocks (BG: "Картата се върти" / "Аватара се върти"); (4) `HeadingAvatar` — `positionElement` now takes `(el, map, courseUp)` and uses map container dimensions; in course-up avatar sits at 70% from top (matching camera padding); arrow locked at 0° in course-up (map rotates instead), rotates to navBearing in north-up; subscribes to settingsStore; (5) `MapShell` GPS callback — in course-up calls `courseUpMapBearing(navBearing)` (MapLibre bearing = navBearing since "bearing = compass direction that is up"), applies `padding.top = 0.4 × containerH`, `duration = 0` (required — animation lag causes lateral drift), suppresses near-zero bearing changes via `rotationThresholdDeg`; reverts map bearing to 0 and clears padding when switching back to north-up; (6) `LeftControls` — heading mode toggle button added after vehicle profile, showing `NorthUpIcon` (compass needle) or `CourseUpIcon` (rotating arrows), title/aria uses i18n labels
- **Fix: TripSummaryBanner navigation panel moved right on Tesla** — was overlapping the CarClock (left edge ~100px ≈ 8%); moved from `left: '19%'` to `left: '25%'` on Tesla browser, now centered between clock right edge and engine simulator button center
- **Fix: AI voice assistant Cancel button stops immediately** — pressing Cancel in any phase (listening, recording, processing) now instantly closes the overlay; root causes fixed: (1) `recorder.onstop` fired asynchronously after `dismiss()` and overrode the idle state with `processing` — fixed with `cancelledRef` guard at top of `onstop`; (2) in-flight STT (`/api/stt`) and AI (`/api/ai-ask`) fetches continued executing after Cancel — fixed by wiring `fetchAbortRef` (an `AbortController`) through both fetches and calling `.abort()` in `dismiss()`; (3) no Cancel button was shown during the `processing` phase — added; both fetch catch blocks also check `cancelledRef.current` before showing error UI so an aborted fetch never flashes an error

## 2026-10-18
- **Fix: Cyrillic text corrupted** — PowerShell `Set-Content -Encoding utf8` writes UTF-8 with BOM (EF BB BF), breaking all Cyrillic characters in the app; restored `i18n.ts` from git and re-applied the heading-mode key deletions using `grep -v` (no BOM)
- **Fix: "t is not defined" crash** — `t` was accidentally removed from the LeftControls import during the course-up cleanup; two remaining `t('controls.vehicleProfile')` calls caused a runtime crash on load
- **Removed "Картата се върти" (course-up) mode** — only north-up remains: avatar arrow rotates to show direction of travel, map stays north-aligned; removed heading toggle button from LeftControls, removed `HeadingMode` type and `setHeadingMode` from settingsStore, removed all course-up bearing/padding logic from MapShell GPS callback, removed courseUp/northUp/courseUpHint/northUpHint/orientLabel keys from all 7 i18n language blocks (35 lines), removed `heading_course_up` / `heading_north_up` voice commands from VoiceAssistant, removed forward-projection code from HeadingAvatar (was only needed for course-up)

## 2026-10-17
- **Course-up forward-only movement — horizontal oscillation eliminated** — root cause: without an active route, raw GPS has ±5m lateral noise relative to the road; in course-up mode the road points "up" so perpendicular noise appears as left/right map oscillation at 1Hz; fix: project GPS displacement onto the current bearing direction — only the forward component advances the displayed position, lateral noise is discarded; 30m safety limit resets to raw GPS if the projection drifts too far from actual GPS position; route snap (when navigating) already provided this guarantee for the route case
- **Avatar stays at GPS location during map pan/zoom** — when the user manually pans or zooms the map (follow mode OFF), the avatar now stays pinned to the actual GPS geographic location on screen; implemented via `map.on('render', updateAvatarPosition)` which calls `map.project([lng, lat])` on every render frame when follow is OFF, and `positionElement()` (fixed padded center) when follow is ON; also subscribes to `followStore` changes so the avatar repositions immediately when follow mode toggles
- **Course-up map rotation fix — diagonal road eliminated** — root cause: raw GPS heading EMA alpha=0.2 required 10+ GPS ticks (≈10 s) to converge after a turn when no route snap; map bearing lagged by 70°+ making road appear strongly diagonal; fix: alpha raised to 0.8 (converges within 2 ticks). Also reverted incorrect commit 5d84a43 which set arrowDeg=(360-navBearing)%360 (geographic north compass); correct behavior is arrowDeg=0 (screen-up = direction of travel) while MapShell rotates the map to align the road
- **Avatar geographic-north orientation + low-speed bearing fix** — two further course-up improvements: (1) avatar arrow in course-up now always points geographic north: `arrowDeg = (360 − navBearing) % 360` counter-rotates the HTML overlay by the same angle MapShell rotates the map, keeping the arrow tip stationary on the geographic north direction while the road rotates beneath; (2) MapShell `PAN_MIN_M` filter (`< 3 m → skip`) was also skipping bearing updates in course-up — at city speeds (< 10 km/h) virtually every GPS tick was skipped, freezing the map mid-turn and causing the road to appear sideways; fix: added `_lastBearing` tracking and in course-up bypass the skip when bearing delta ≥ 1.5°
- **Course-up lateral drift fix — root cause eliminated** — two simultaneous bugs caused avatar to appear sideways: (1) EMA smoothing on snap bearing lagged 2-3 ticks at each segment change, causing the map to rotate to the wrong angle; fixed by using exact snap bearing instantly (EMA kept only for raw GPS heading fallback); (2) `easeTo(duration=500)` in course-up let bearing and position animate over 500ms while next GPS tick arrived with a new bearing mid-animation; fixed by `duration=0` for all course-up panning; (3) added route progress tracking in snap — searches only from (currentSegIdx-3) forward so snap never jumps back to already-passed segments

## 2026-10-16
- **Voice report confirmation + auto-close** — when a road event is reported via voice assistant through the Докладвай button, the report modal now briefly shows a ✅ green confirmation card with the AI's confirmation text for 2 seconds, then automatically closes the panel; previously the modal closed silently with no feedback
- **Course-up mode complete rewrite** — replaced hard anti-jitter cutoff with EMA bearing smoothing (lerpBearing, alpha=0.5 for snap / 0.25 for GPS); added direction-guard to snapToRoute: if nearest segment bearing is >90° off from current heading (U-turn return leg), it is flipped 180° to always match direction of travel; eliminates avatar pointing outside road and moving backwards on any street type
- **Avatar fixed-position overlay (pre-MapLibre behavior restored)** — rewrote HeadingAvatar to use a `position:absolute` div appended to the map container instead of a MapLibre Marker; avatar stays at a fixed CSS screen position (`cx = w/2`, `cy = h/2 + topPad/2`) while the map pans underneath; eliminates all GPS drift/coordinate-projection errors permanently; restored original arrow SVG (tip at `(14,3)`, circle `r=13`, full 76px size — was incorrectly shrunk in a prior commit); rotation formula unchanged (`courseUp ? 0 : bearing`); arrow always points north/forward, always centered on road
- **Course-up mode fix — no lateral drift** — map rotation uses smooth route-segment bearing (getNavBearing) instead of noisy raw GPS heading; map centering uses snapped road position (getNavPosition) so car never drifts sideways off the road in course-up mode; avatar arrow tip fixed at element center so rotation never displaces it laterally; heading mode toggle restored in LeftControls — redesigned avatar SVG so the sharp tip is exactly at the element center; CSS rotation always pivots around the tip, keeping it pinned on the snapped road position regardless of direction; exported `getNavBearing()` from HeadingAvatar so MapShell uses the route-segment bearing (smooth, jitter-free) instead of raw GPS heading for course-up map rotation — road and avatar are now aligned in course-up mode

## 2026-10-15
- **Fines Charging API integration** — added new EV station provider sourced from `https://public.finescharging.com/v1/locations.geojson`; Fines stations are Bulgaria-only and take highest priority in the BG merge; new `StationSource = 'fines'`; provider file `api/_lib/providers/fines.ts` (5-min cache, no auth); Fines markers shown in teal (`#0ea5e9`) with bold "F" identifier — the API has no logo/brand field so color+letter serves as branding; live availability polling is a frontend-side option via `/v1/live.json` (separate endpoint)
- **Докладвай → inline voice indicator** — report modal now shows a blue listening bar (🎤 + countdown 3→2→1) when voice is active; voice assistant panel is suppressed (hidden) — it runs silently in background; voice command auto-reports and closes modal; no speech in 3s → indicator disappears, modal stays for manual selection
 — pressing Докладвай now simultaneously opens the report modal AND starts the voice assistant in report-mode; it listens for 3 seconds — if a voice command is detected (e.g. „камера тук") it processes and auto-reports; if no speech in 3s it silently closes while the report modal stays open for manual input
- **BottomDock layout** — removed EV stations toggle button; new order: Sound engine (left) → Докладвай (center) → Route (right); Sound engine and Route buttons reduced 30% in size; volume panel now floats to the LEFT of the engine button
- **Voice assistant button label** — added small "AI ГЛАС" label under the mic icon in LeftControls so users know the button activates the voice assistant
- **Report button voice hint** — added second line hint inside the Докладвай button (e.g. _или кажи „камера тук"_) in all 7 languages, prompting users to report via voice assistant
- **Avatar road-snap + never-backwards heading** — avatar now snaps position to nearest route segment (within 60 m) so it never floats off the road; heading derived from route segment bearing (always forward) instead of noisy raw GPS; heading jumps >100° are suppressed so avatar never appears to drive in reverse; course-up mode unchanged (arrow always 0°, map rotates)


- **RouteLayer v6 — canvas overlay (bypass MapLibre GeoJSON pipeline)** — after 5 failed attempts using `addSource`/`addLayer` with MapLibre's GeoJSON vector layer system, switched to a plain `<canvas>` element positioned over the map container; route is drawn with the Canvas 2D API using `map.project([lng,lat])` for coordinate conversion and `map.on('render', redraw)` to stay in sync with pan/zoom/rotate; primary route is solid blue `#2B7FFF` (7px with glow), alt routes are dashed semi-transparent; completely bypasses MapLibre's Web Worker / WebGL shader pipeline that appears non-functional on Tesla browser

## 2026-10-14
- **RouteLayer v4b — route line fix (isStyleLoaded gate removed)** — `isStyleLoaded()` in MapLibre checks raster tile cache, not just style spec; was returning false while tiles loaded → `draw()` exited early forever. Fix: remove the check entirely; `addSource`/`addLayer` succeed right after `style.load` fires regardless of tile loading state
- **RouteLayer v4 — route line fix (rAF fallback)** — React children effects run before parent's; MapShell sets `mapInstance` in its own `useEffect`, so `getMap()` was null when RouteLayer's effect ran first; v1–v3 all returned immediately with no listeners set up. Fix: `requestAnimationFrame` defers `init()` to after MapShell's effect fires (same pattern as SectionLayer)
- **Remove "Зареди по пътя" (EV stations along route)** — removed the expandable EV charging stations section from RoutePanel; also cleaned up related state, imports, `StationRow`, `ChevronIcon`, and `useMemo` usage; Hide button remains always visible
- **Migration regression fixes** — replaced 4 leftover `map.setView()` (Leaflet-only API) calls with MapLibre equivalents (`map.easeTo` / `map.jumpTo`); also fixed coordinate order (`[lat,lng]`→`[lng,lat]`) in CountryPicker country-center branch; affected features: CountryPicker confirm, SearchBar EV station select, MeetupList "go to map", VoiceAssistant "center" command
- **Avatar size +15%** — increased GPS avatar from 66px to 76px for better visibility on Tesla touchscreen
- **Avatar heading fix (course-up mode)** — in "map rotates" mode the avatar arrow now always points toward the top of the screen (= direction of travel); fix: read `settingsStore.headingMode` directly instead of `map.getBearing()` (animated bearing gave wrong values mid-animation)
- **Avatar z-index fix** — GPS avatar marker now always renders above all other map markers (camera, section, event) via explicit `z-index:10` on the marker element
- **RouteLayer rewrite v3** — unconditional cleanup via bare `try{removeLayer}catch{}` (no getLayer guards), persistent `map.on('style.load',draw)` listener instead of `once`, draw() is idempotent (cleanup→add fresh with real data); eliminates all "source already exists" cascade failures permanently
- **Route line fix** — rewrite RouteLayer.tsx with defensive guards (`getSource`/`getLayer` checks before add), try-catch for map operations, `setData()` for in-place updates, proper click-handler cleanup via clicksRef, and `triggerRepaint()` after draw; also upgraded GeoJSON payload to FeatureCollection for better MapLibre compatibility
- **AI rate limit UX fix** — when all Groq models fail with 429 (org-level rate limit), return HTTP 429 with a user-friendly localized message instead of the raw "All models failed" error string; message is returned in the session language (bg/no/sv/fi/nl/de/en)
- **MapLibre GL JS migration** — complete rewrite of all map rendering from Leaflet to MapLibre GL JS (WebGL)
  - `MapShell.tsx`: new MapLibre map init, course-up via `easeTo({bearing})`, perspective pan via `setPadding`, tile switching via `setTiles()`, traffic layer toggle
  - `HeadingAvatar.tsx`, `EventMarkerLayer.tsx`, `MeetupLayer.tsx`, `SavedPlacesLayer.tsx`, `CameraMarkerLayer.tsx`, `EvMarkerLayer.tsx`: all markers migrated to `maplibregl.Marker({element})`
  - `SectionLayer.tsx`, `RouteLayer.tsx`, `RoadworksLayer.tsx`, `CountryBoundsLayer.tsx`: all polylines/rectangles migrated to GeoJSON sources + line layers
  - `LocationButton.tsx`: `setView` → `easeTo({center:[lng,lat]})` (MapLibre coordinate order)
  - `ZoomControls.tsx`: `zoomIn(1)` → `zoomIn()` (MapLibre API)
  - `globals.css`: Leaflet CSS → MapLibre GL CSS, all popup/map class names updated
  - Admin map (`AdminApp.tsx`) intentionally stays on Leaflet (not Tesla-facing)
  - Build: 0 TypeScript errors, 0 build errors

## 2026-10-13
- Added 2026 vehicle configs: Model 3 Performance (2026), Model Y Long Range RWD + Performance (2026)
- Repositioned TripSummaryBanner on Tesla browser — no longer overlaps EV filter button (left: 19%)

## 2026-10-12
- Voice assistant: semantic road event reporting in all platform languages ("полиция тук", "инцидент тук", "камера тук", "опасност тук", etc.)
- Voice assistant: GPS pre-capture at activation moment — marker placed at actual location before command processing
- Voice assistant: set home/work via voice ("дом тук", "работа тук")
- Engine simulator OFF button moved to overlay badge (top-right corner of main engine button)
- EV filter bar disabled by default for new users (was enabled)

## 2026-10-03
- Engine simulator: added TEST button (bypasses GPS requirement for testing sounds)
- Germany added to DE sync group
- Navigation panel and UI fixes

## 2026-09-22
- Navigation auto-zooms +3 levels on route start
- Engine simulator OFF button added (standalone below engine button)
- Speed sections auto-close on exit
- Speed HUD dark mode support
- Navigation popup resize improvements

## 2026-09-20
- Complete rebranding: WazeSync → TeslaNavSync (scheduled tasks, scripts, logs)
- All sync groups migrated to teslanav.com API — Waze dependency fully removed
- 4-quadrant tile scanning for cities, NL, BE (reduces pacing 3x)
- Route group bypass for WazeGuard (teslanav.com is independent)
- Fix: don't alert on 0 police — only alert when all requests fail
- Fix: locale-safe epoch ms calculation (DateTimeOffset)
- Fix: warm-up to first tile coords instead of hardcoded Sofia for BE/NL

## 2026-09-18
- Reverted MapTiler tiles → back to OSM (MapTiler requires API key)
- Added MapTiler API key validation (rejects short/placeholder keys before use)

## 2026-09-12
- Meetup toast notification size reduced 40% (padding/font/radius scaled down)
- Fix: search history star button visible — 36px touch target with border
- Voice assistant: open/close Support and Rating panels by voice
- Vehicle profile panel made 15% smaller
- AI language auto-detection improvements

## 2026-09-10
- Smooth course-up rotation improvements
- Avatar rendering fix
- AI assistant: unique user stats tracking added

## 2026-09-08
- MapTiler dark + bright Voyager tiles (later reverted due to API key requirement)
- Voice log history page added
- Smoother course-up rotation

## 2026-09-07
- Fix: EV stations hidden when filtersBarEnabled=false in localStorage
- Reverted Carto tiles → OSM (Carto now requires API key)
- Voice mic gain fix
- Route panel 15% smaller; dismiss pill always visible

## 2026-09-06
- Fix: VAD now uses AnalyserNode on Tesla — removed broken chunk-size VAD that stopped recording after 2s
- Skip Groq "allam" model + trim system prompt examples to reduce token count
- Route panel: bottom-left position + compact pills
- Tesla 2026.26 firmware: multi-signal viewport compatibility mode (no UA dependency)
- Speed section card 25% smaller + compact route panel
- Engine button moved to right side of bottom dock
- AI assistant: history/stats + bidirectional voice commands (voice can open all panels)
- Route panel: wider (460px), above bottom dock (bottom:90), clears left controls

## 2026-09-04
- Fix: Tesla VAD uses chunk-size (prevents radio from auto-playing on voice activate)
- Route panel on Tesla: same size as desktop Chrome (maxHeight scroll guard only)

## 2026-09-03
- Improved Whisper STT accuracy on Tesla browser
- VAD: MIN_RECORD_MS 700→3000ms, SILENCE_MS 1600→2200ms, lower blob threshold
- Voice transcript now visible in answer phase (command shown in spoken language)
- Removed stale whisperLang reference

## 2026-09-02
- Fix: Groq 429 per-model rate limit → skip to next model (not fatal stop)
- Fix: skip groq/compound model on 413 Too Large

## 2026-09-01
- Engine sounds initial implementation (V8, hybrid audio engines)
- AI voice STT (Speech-to-Text via MediaRecorder + Groq Whisper)
- Camera sync improvements
- Visitor map
- Route fixes
- Admin panel improvements

## 2026-08-28
- AI: full site knowledge base, all controls, meetup/charger navigation
- AI sees full vehicle profile (model/year/trim/efficiency/Tesla connection/charging state)
- Speed section: 50m deviation abort, manual dismiss, double-beep exit sound
- Strengthened language detection: always respond in question's language
- AI model fallback chain + qwen model skip + daily voice usage limit

## 2026-08-27
- AI voice assistant: full settings control + rich vehicle context
- AI dynamically queries Groq /models endpoint and picks first available model
- Auto-skip decommissioned (400/404) and too-large (413) Groq models
- Updated Groq model: llama-3.1-8b-instant → llama-3.3-70b-versatile
- 25s AbortController timeout + safe buildContext()
- STT: reliable base64 via FileReader + native FormData for Groq Whisper
- Auto-fallback: SpeechRecognition network error → MediaRecorder + Groq Whisper
- Microphone access root-cause fix + full voice architecture

## 2026-08-26
- **TesRadar AI voice assistant** launched (Groq free tier, llama-3.1-8b-instant)
- Comprehensive responsive layout fixes (avatar, menus, panels, banners)
- Fluid UI with vh-based clamp() sizing throughout
- DEFAULT_ZOOM increased from 16 to 18
- Switched to OSM tiles (free, no API key required) + CSS dark mode filter
- Avatar positioned 20% below center in course-up mode

## 2026-08-25
- Fix: iOS Safari flex bug in onboarding scrollable div (minHeight:0)
- Fix: onboarding sticky footer button always visible on mobile

## 2026-08-18
- Fix: onboarding panels scrollable on mobile — button always reachable

## 2026-08-13
- Fix: camera sync bugs (wrong Redis key for single-region, Overpass silent timeout, increased fetch limits)

## 2026-08-10
- Added camera crons for SE/FI/NL/BE/DE + manual sync buttons
- Visitor country now derived from GPS coords (not selected app country)
- Fix: visitor dots on admin map (race condition + auto-refresh)
- Germany: visitor tracking, popup rotation, zoom+1

## 2026-08-09
- Germany (DE) added: cameras, charging stations, full German UI

## 2026-08-04
- Engine Pack Builder admin tool added
- Real Muscle Car V8 and Dodge Hellcat SRT 6.2L V8 engines (both later reverted due to sample quality)

## 2026-08-02
- W12 louder default volume + collapsible volume panel
- Engine volume slider added
- WazeGuard fixes + route sync 4h schedule

## 2026-07-26
- All new UI strings translated across all 6 languages
- 'Engine Simulator' toast shown on engine button press
- Speed limit sign removed from UI
- СЪБИТИЯ button fixed (now opens meetups list, not road events)
- Events list panel added; button renamed Събития → Маркери

## 2026-07-22
- Engine sound: split-rate rAF for smooth deceleration + fast acceleration response
- Lower RPMs, earlier gear shifts, smooth downshift landing

## 2026-07-21
- W12 Bentley synthesized engine sound added

## 2026-07-20
- Engine sound lag eliminated with rAF frequency interpolation
- AMG S63 V8 synthesized engine with exhaust pops on hard deceleration
- Real-audio engines made dynamic with hybrid synth+audio architecture
- Open Header V8 + S63 AMG real-audio engine sounds
- V8 Muscle 6L+ second engine sound with 3-state dock cycle
- **Live V8 engine sound simulation** driven by GPS speed (initial implementation)

## 2026-07-15
- Lock Sound modal translated to active language

## 2026-07-12
- Meetup notification banner moved below stats card (top-right)
- Section banner hides when leaving section; entry from end-camera side supported

## 2026-07-11
- City name shown in meetup upcoming notification banner
- Meetup notifications appear up to 2 days before event
- NL/BE camera sync crons paused
- Fix: avg-speed section entry detected regardless of where car is on section

## 2026-07-10
- Course-up (rotating map) set as default heading mode
- Per-section reverse-direction block replaces global exit cooldown
- Section exit panel shows for full 20s without override

## 2026-07-08
- Fix: avg-speed section always showed 0 speed (GPS timestamp unit bug)

## 2026-07-05
- Fix: bypass route cache on reroute + OSRM timeout added
- A2 Хемус reverse section added (Ignatiyevo→Devnya, westbound)
- ENTRY_M increased to 350m for reliable section detection
- Turn instruction HUD moved next to heading-toggle button

## 2026-07-03
- Belgium camera sync switched to lat bands (south/north) to fix merge conflicts
- **Tesla lock sound modal** with one-time email download links

## 2026-07-01
- Third Overpass mirror + User-Agent header for camera sync

## 2026-06-30
- BG_EN country option replaced with global EN language toggle button
- **Belgium** added as fully supported country (cameras, stations, sections)

## 2026-06-28
- TripSummaryBanner: initial implementation during active navigation
- TripSummaryBanner replaces SHOW pill after navigation starts
- Mobile layout fixes (RoutePanel full-width above BottomDock, TripSummaryBanner no clipping)

## 2026-06-25
- **Community meetup events** full feature set:
  - Attend/interest RSVP buttons with live counts
  - Recurring events + description field
  - Mutually exclusive RSVP (attend XOR interest)
  - Admin meetup editor (description, recurrence, RSVP stats)
  - Hide Edit button for non-creators
- Fix: count unique visitors instead of tabs in online counter
- Mobile UX refinements (gear button, filter bar, banner)

## 2026-06-14
- Rerouting and turn-instruction update reliability improvements
- Police first-alert threshold reduced from 700m to 500m

## 2026-06-08
- All remaining hardcoded Bulgarian strings replaced with t() translations
- Meetup deep links: shareable URL opens detail modal
- Meetup edit always visible + admin full edit access
- Meetup markers shown on admin map

## 2026-06-07
- Terms & Privacy modal
- Admin event editing directly on map
- Meetup detail: navigate button, follow only for non-owners
- Meetups in admin panel, email notifications, report-menu quick actions
- **Community events (meetups)** initial implementation

## 2026-06-06
- Closed-road icon + status labels for traffic/roadworks
- Fix: Tesla browser OOM crash prevention with large station counts

## 2026-06-05
- **Version bumped to v2.0**
- Police TTL reduced to 2h15m; alert only in direction of travel
- EV filter bar: separated bar-enabled vs expanded state
- EV filter bar show/hide toggle added
- Live Tesla battery shown in trip planning modal
- EV charging stations show/hide toggle in settings
- Onboarding updated (all 3 steps reflect current features, no Waze references)

## 2026-06-04
- Fix: precise city navigation + phonetic Bulgarian search
- Locations shown first in search results (charging stations second)
- Roadworks: full closed-section polyline drawn in red
- Fix: show 'ДОМ — Не е избран' when no home/work saved

## 2026-06-03
- Allow small/residential streets in routing and rerouting

## 2026-06-02
- Hide wazesync: internal descriptions from police marker UI
- Always preserve existing stations — never delete on provider failure
- Fix: fetchOSRMRoute undefined in reroute() + deviation threshold lowered to 50m

## 2026-05-31
- Fix: replaced all instances of teslaradar.tech with correct domain **tesradar.tech**

## 2026-05-28
- Redis: gzip-compress values to stay under Upstash 1 MB limit

## 2026-05-25
- Removed entire Waze police ingestion pipeline (no longer needed)
- Added server-side proxies for Overpass and Valhalla
- Resolved all TypeScript build errors

## 2026-05-23
- WazePoliceLayer map overlay consuming /api/police/live
- Production-grade police ingestion microservice via GitHub Actions + Neon + Upstash
- Multiple proxy/capture fixes for Playwright-based scraping

## 2026-05-21
- **Netherlands** fully supported: charging stations, cameras, 74 trajectcontrole sections, Dutch UI
- Country bounding-box overlay shown at low zoom levels
- Netherlands OCM split into west+east to cover Amsterdam/Rotterdam density

## 2026-05-20
- EV station comment button (email + admin map markers)
- User-submitted stations shown as orange markers on admin map

## 2026-05-15
- **User-submitted charging stations** with edit/delete own station + email approval flow
- 'Добави станция' (Add Station) button added to report modal

## 2026-05-14
- OCM pagination + Overpass timeout fix — recovered 1000+ missing Bulgarian stations

## 2026-05-11
- Speed sections: replaced exit banner with persistent bottom history bar

## 2026-05-10
- Via A2 Хемус toggle button in RoutePanel
- Settings panel, car clock, section HUD, Valhalla routing

## 2026-05-04
- Bulgarian avg-speed sections updated to official КАТ list (71 total)
- Section polylines draw along actual road geometry via OSRM
- All coordinates replaced with certified camera positions from official KML

## 2026-05-03
- Daily heal cron for EV stations (auto-retry when providers fail)
- EV pipeline: 100m dedup, price enrichment, sync safety guard, OCM retry

## 2026-05-01
- Roadworks: retry on error, persist visibility, fallback to yesterday's feed

## 2026-04-25
- Centralized performance profiles + AMD Lite mode

## 2026-04-23
- Bulgaria official road closures from datasheet.api.bg
- TomTom live traffic overlay with toggle button (moved to right controls)
- Redis: graceful in-memory fallback when Redis exhausted; daily commands reduced 5x

## 2026-04-20
- Tesla OAuth: split Bulgaria into BG (native) + English option
- Tesla: partner public key at well-known URL + partner region registration
- Tesla: auto-recover null vehicleIdentifier, store VIN, faster polling

## 2026-04-18
- **Tesla live battery** in stats card, tap-to-refresh, wake sleeping car
- Tesla server-side vehicle state cache (cache-first, cheap polling)
- Navigation: perspective camera mode (pan ahead on active route)
- Fix: false reroutes on highways (segment projection for deviation check)
- Google Analytics GA4 added

## 2026-04-17
- Route panel auto-minimizes on START
- Sweden and Finland added to station sync
- Solid police icon for better Tesla screen visibility

## 2026-04-13
- Never notify user about their own reported markers
- Blue background for turn instruction HUD
- Home/Work always visible in search + bigger star button

## 2026-04-12 — Rebrand
- **Rebranded: Tesla RADAR → TesRadar**
- Real-time online user counter (bottom-left)
- Streets/addresses search + favorites + Home & Work quick navigation
- Course-up (map rotates) as default heading mode
- Road speed limit sign next to rating star

## 2026-04-11
- **Sweden & Finland** added: cameras, avg-speed sections, country support
- Model S trims added for all eras (60/85/90/100 kWh)
- Production domain corrected to tesradar.tech everywhere
- Accident marker TTL reduced from 5 days to 3 hours
- Free map panning during navigation; recenter re-enables follow

## 2026-04-08
- **Norway** added: cameras, charging stations, avg-speed sections
- Camera sync: Redis-backed cache, Overpass tile splitting for large countries
- Admin: permanent markers, hide/show toggle, export/import JSON, stats by country/type/city
- Police TTL corrected to 2 hours

## 2026-03-27
- Larger controls, filter colors, more route options

## 2026-03-25
- Turn-by-turn navigation, offline cache, speed alerts, search history, tile crossfade
- EV stations along active route shown in RoutePanel
- Full Bulgarian UI
- Event voting, deny auto-delete, long-press reporting
- Clustering + power color coding

## 2026-03-23
- Station issue reporting + last updated timestamp
- Tesla UX polish
- PWA / offline tile caching
- Admin panel (initial version)

## 2026-03-22 — Initial Launch
- Map foundation (Leaflet, OSM tiles, course-up, GPS tracking)
- EV charging stations (OCM + Overpass, Redis cache, weekly cron sync)
- User-reported road events (police, accidents, cameras, hazards)
- Driving routes via OSRM + rerouting
- Proximity audio alerts
- Admin panel
- Bulgarian UI
