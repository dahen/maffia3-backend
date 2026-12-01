# Arbetsplan och idébank

Läs BESLUT.md för användarbekräftade krav. Detta dokument innehåller även
förslag som inte ska behandlas som nya krav från användaren.

## Nu: spelbar GM-prototyp

- Tät tabell: spelare/roll, vinstgrupp, powers, val, inkommande handlingar,
  GM-svar, anteckningar, klar/väntar, blockering och inkallning.
- Kort fasrad: Möte → Natt → Gryning → Morgon → Nytt dygn.
- Samma tabell genom faserna; inga automatiska hopp mellan stora arbetsytor.
- Simulera en spelares val via vanliga inlämningsregler; testknapp för saknade
  handlingar. Blockerade spelare ska också kunna simuleras.
- Testpartier med 8 och 25 fiktiva deltagare, djurroller och grupphandlingar.
- Läsa tidigare dygn utan att byta det aktiva dygnet.
- Bakåt/framåt i testparti, välj sparat steg och behåll alternativa grenar.
- JSON-export av hela partiets revisionshistorik som komplement till SQLite.
- Personlig GM-chatt och gruppchatt med synlig olästindikering.
- Temaväxling Djungel/Klassiskt utan ändring av spellogiken.
- Offentliga rollnamn kan väljas per parti; hemliga som standard, rollnamn först
  vid spelarval när inställningen är på. Implementerat och automatiskt testat.
- Exempel med 4 grupper och 2–3 förmågor per spelare. Varje förmåga har en
  riktig tabellrad så att val och GM-besked ligger på samma höjd.
- Inkommande direkt efter Spelare / roll, gemensam cell för hela rollen.
- player-kill / player-other och GM-bekräftade dödsorsaker med referens till
  ursprunglig handling och utförare. Dagens utfall registreras separat i Möte.
- Enter sparar och fokuserar nästa tillgängliga GM-besked, också när en färdig
  roll försvinner från filtret Väntar. Sparfel ska bevara utkast och fokus.
- Gryning: förväntade men ännu osparade GM-besked har ljus bärnstensfärg,
  markerad kant och texten "Saknas – skriv besked…" i respektive fält.
  Färgen försvinner först när beskedet sparats. Inga sådana markeringar för
  döda roller, historiska dygn eller förmågor där besked inte behövs.
- Fasstatus visar allt inskickat/allt sparat med grön knapp till nästa fas,
  annars antal återstående val/besked och möjlighet att filtrera på Väntar.
  Servern kräver särskild bekräftelse av aktuell lista för att gå vidare med
  utestående arbete. Listan gäller hela partiet, oavsett tabellfilter.
- Anteckningstypen Morgon visas som läsunderlag på GM:s morgonvy, på samma
  kort som dödsfall om spelaren är död, annars under Övriga morgonanteckningar.
  Bestående och vanliga dygnsanteckningar tas inte med i läsunderlaget.
- Två sorters rollanteckningar: bestående (föremål, antal, längre tillstånd)
  och dygnsvisa (börjar tomma nästa dygn). Korta utdrag visas i tabellen,
  med direktredigering i egen kolumn och även redigering/tömning i rolldetaljerna.
  Kolumnen har en höjdjusterbar textarea och växel Bestående/Dygn N; inga
  osparade utkast kastas vid växling. Båda är GM-hemliga och historikbevarade.

## Härnäst: färdigställ spelupplevelsen

- Mobil spelarvy implementerad: roll, vinstvillkor, powers, kvittenser och chatt.
  Nästa verifiering: användarens telefon på samma wifi.
- GM:s "se som spelare" är implementerad: kompakt sidopanel med serverfiltrerad
  datavy, skrivskydd som standard och uttryckligt skrivläge i testpartier.
- Tangentbord: snabbt spara GM-svar och gå vidare till nästa rad.
- Massmeddelande till alla levande eller endast ej klara.
- Synlig nedräkning med serverdeadline och direkt GM-kontroll, inga automatiska chattutskick eller fasbyten.
- Läsning och "hanterat" separata för GM-chatt.
- Tydlig hantering av döda spelare, grupputförare och villkorade powers.
- Simulering av spelarchatt och flera samtidiga spelare.
- Verifiera 25 spelare över 10 dygn samt mobil vila/återanslutning.

Flera av punkterna ovan har nu implementerats i första prototypen; se SESSION.md
för faktisk status. Separat loggsida, GM-morgonvy, broadcasts, servernedräkning
och simulering av spelarchatt ingår redan i den pågående leveransen.

## Morgonunderlag och logg

- Morgonvyn är GM:s mobilanpassade berättarstöd, inte spelarens privata svar.
- Registrera dödsfall med orsak natt/hängning och en valfri formulerad ledtråd.
- Visa namn, roll, grupptillhörighet, rollbeskrivning, vinstvillkor och powers
  som stöd. GM väljer själv vilken del som berättas för spelarna.
- Separera nattens dödsfall och hängningen före natten.
- Loggen visar konkret vem som valde vad, GM-besked, statusändringar,
  aktivering av powers, dödsfall/ledtrådar, chatt och broadcasts per dygn.
- Visa aktivt förlopp som standard; alternativa testgrenar väljs uttryckligen.
- Sökning, dygnsfilter, händelsetyp och JSON-export.
- Framtida idé: en sammanhängande slutberättelse, utskriftsvy och mer polerade
  berättarkort. Inga automatiskt fabricerade spelhändelser.

## Förberedelseportal: fyra must-have-sidor

Implementerat:

- Rollbibliotek med CRUD för roller, powers, wins och grupper. Roller kopplas
  till grupp, vinstvillkor och en eller flera förmågor.
- Partimallar: namn, tema, spelarantal och lika många rollplatser. Samma
  rolldefinition kan förekomma på flera platser. FK skyddar använda poster.
- Spelare: separata test-/skarpa listor. Testgenerering med slumpade PIN,
  namngivna konton, återanvändning, ändra namn/PIN, ta bort ur lista.
- Starta parti: antal valideras, fristående fördelningsutkast skapas, roller
  slumpas/flyttas manuellt, explicit godkännande gör partiet Live.
- Nollställning av förberedelse avpublicerar dess Live-parti men bevarar
  det gamla partiets hela historik. Nytt godkännande skapar en ny spelinstans.
- Ett Live-parti, ingen partiväljare för spelare; globala SSE-notiser vid byte.
- Exempelbibliotek: 33 roller, 17 powers, 4 wins, 4 grupper och tre mallar.

Nice to have / idébank:

- Spara och läsa in ett helt speltillstånd för test, separat från mallflödet.
- Importera utvalda V2-definitioner utan personnamn, anteckningar eller status.
- Kamera/incheckning från V1 är nu implementerat med fristående ankomstlista och aktiv-/inaktivhantering.
- Balansanteckningar och mer avancerad jämförelse mellan rollkombinationer.

## Teknisk riktning (agentens val, kan omprövas)

- React/Vite/TypeScript/Tailwind, Express/TypeScript, Node:s inbyggda SQLite.
- SQLite WAL, parametriserade frågor, transaktioner och versionssatt schema.
- Första implementationen använder beständiga oföränderliga revisioner med
  hela speltilståndet i JSON. Varje revision pekar på sin förälder och innehåller
  alla hittills skapade dygn. En separat pekare väljer aktiv revision.
- Inga DELETE av revisionshistorik. Händelser efter bakåtsteg bildar ny gren.
- Detta är en enkel första modell för små partier. Innan större chattmängder
  eller långtidsdrift: mät filstorlek; överväg separata oföränderliga meddelanden
  och strukturellt delade snapshots för att minska duplicering.
- Föreslaget framtida relationsschema kan normalisera rundor/actions utan att
  ändra produktbeteendet eller tappa gamla revisioner. Gör det behovsstyrt.
- GM-redigering av roller under spel måste ha tydlig policy; inga oavsiktliga
  sidoeffekter från mallar. Nuvarande prototyp versionssätter spelkopian.
- SSE skickar endast notifiering om förändring, klienten hämtar aktuell vy.
  Efter återanslutning hämtas full vy så missade notifieringar inte tappar data.
- Meddelande-ID från klienten gör omsändning idempotent.
- Sessionscookie och serverfiltrering: inga GM-noteringar, blockeringar eller
  opublicerade GM-svar får läcka till spelarens API-svar.
- Normala partier har läsbar historik; återställning av aktivt tillstånd är en
  uttrycklig testfunktion, inte en vanlig knapp i skarpt spel.

## Viktiga verifieringsfall

- Två gruppmedlemmar ändrar samma val; exakt en utförare visas.
- Blockering ändrar varken spelarens svar eller inlämningsmöjlighet.
- Natt → Gryning döljer besked tills Morgon, inkallning döljer besked.
- Föregående dygn förblir orört när ny runda startar.
- Bakåt flera steg, framåt flera steg, avvikande gren, återbesök gammal gren.
- Omstart av server bevarar aktiv revision och alla grenar.
- Ny liveuppdatering skriver inte över osparat GM-utkast.
- Skickat meddelande + tappad kvittens + omsändning ger ett meddelande.
- Otillåten rumsåtkomst och åtkomst till annat parti nekas.
- Kontrast, tangentbord, normal datorskärm utan sidledsskroll.

## Nästa återkoppling: kamera och ankomstlista

Implementerat: gemensam iPad-kamerastation som V1, fristående incheckning före
partimall, foto, GM-manuell närvaro,
avaktivering av uteblivna, startkrav för aktiva, målbild, levandelista och
GM-miniatyrer. Testa faktisk Android-kamera och översiktens täthet med användaren.

Nedräkningen är användarverifierad. Färgerna följer inskickat/återstående,
GM-kontroll ligger direkt i nattvyn och automatiska chattpåminnelser är borttagna.
Manuella broadcasts behålls. Alla fasbyten är fortsatt GM:s beslut.

Framtida nice-to-have: fotoexport ihop med JSON-export, och import av hela
speltillstånd. SQLite-backup innehåller redan bilddata.


## Nästa driftsteg på mini

Kod för GM-uppdateringssida, hosttjänst och GitHub/GHCR-releaseflöde är klar.
Mini-chatten ska följa deploy/README.md och deploy/MINI-HANDOFF.md för verklig
installation: Docker-åtkomst, privat nyckel/nätkoppling, registry-behörighet,
första release/manuell bootstrap och återställningstest på separat volym.
Därefter ett verkligt knapptest mellan två releaser. Ingen deploy har gjorts
från Windows. Automatisk backuprotation, hostens egen uppdatering och helt
automatisk databasrollback ingår inte i första versionen.
