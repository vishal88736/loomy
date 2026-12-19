/** The same silhouettes as the chat picker, with pen-and-pencil props for each job. */
import { type CSSProperties, useId } from "react";
import { avatarDefinition } from "@loomy/contracts/avatar";

export type Character = "mango" | "marigold" | "summit";
const fills = { mango: "var(--tangerine)", marigold: "var(--denim)", summit: "var(--lilac)" };
const shade = {
  mango: "M21 78l11-12-7 14 11-13-8 17 15-16-10 17 14-15-7 15 12-13-6 11 14-14-6 11 15-15",
  marigold: "M12 56l8-8-6 11 7-7m1 24 10-14-5 17 13-15-9 14 14-12-6 11 8-9-4 15 14-15-10 19 17-19-9 18 13-14-3 7 13-11-5 10",
  summit: "M11 70l14-14-12 21 22-19-18 22 19-15-11 15 14-10-8 11 13-11-5 10 14-10-4 10 12-10-3 10 11-10-4 10 12-11-4 10 12-11",
};

export function Doodle({ bot, working = false }: { bot: Character; working?: boolean }) {
  const { body, eyes } = avatarDefinition(bot);
  const x = eyes.x + (working ? bot === "mango" ? 6 : -3 : 0);
  const y = eyes.y - (working ? 5 : 0);
  return <svg aria-hidden viewBox={working ? "-12 0 124 110" : "0 0 100 100"} className="doodle" fill="none">
    <g strokeWidth={working ? 1.95 : 2.35}>
      <path fill={fills[bot]} d={body.path} />
      <path d={shade[bot]} strokeWidth="2.3" opacity=".21" />
      <path d={bot === "mango" ? "M29 44Q32 32 45 31M28 49l-.5 2" : bot === "summit" ? "M22 54L36 27M20 58l-1 2" : "M22 34Q21 20 33 24M41 23q3-9 12-8"} stroke="var(--color-sheet)" strokeWidth="2.6" opacity=".72" />
      <g className="bot-eyes" strokeWidth="6.2">
        <path d={`M${x-8} ${y-5}v11m16 -11v11`}/>
      </g>
      {working && bot === "mango" && <g transform="translate(47 69) rotate(-12)">
        <path d="M0 0L48 1L47 31L0 30Z" fill="var(--color-sheet)"/>
        <path d="M1 28L18 14M46 29L30 14M0 0L23 19L48 1"/>
        <path d="M24 22Q13 15 20 13Q22 12 24 15Q28 10 30 14Q32 16 24 22" fill="var(--poppy)" strokeWidth="1.3"/>
        <path fill={fills.mango} d="M-5 11Q6 9 6 15T-4 21Q-12 21-10 15ZM49 13Q41 10 41 17T50 22Q57 20 54 15Z"/>
      </g>}
      {working && bot === "marigold" && <g>
        <path fill={fills.marigold} d="M78 73Q94 67 93 82Q91 92 75 86Z"/>
        <path d="M2 57L59 56Q63 56 64 60L72 91H11Z" fill="var(--color-sheet)"/>
        <path d="M9 87L66 86L68 91H11Z" fill="var(--periwinkle)" stroke="none"/>
        <path d="M11 91L86 90Q88 96 84 97L14 98Z" fill="var(--color-page)"/>
        <path d="M36 67l2.6 5 5.4.6-4 3.8 1.1 5-5-2.6-4.7 3 1-5-4.3-3.9 5.3-.8z" fill="var(--butter)" strokeWidth="1.35"/>
        <path d="M7 62l1 5M89 27l8-9m-3 16 11-3m-10 9 7 2"/>
      </g>}
      {working && bot === "summit" && <g transform="translate(0 64) rotate(5)">
        <path fill="var(--color-sheet)" d="M8 2L36 8L61-1L88 4L87 31L61 27L36 36L8 30Z"/>
        <path d="M12 8l17 4-9 8-8 1zM38 29L51 13L57 22ZM67 6l16 3-2 15-8-6z" fill="var(--mint)" stroke="none"/>
        <path d="M35 9L36 35M61 0V26" strokeWidth="1" />
        <path d="M22 26Q29 11 42 18T70 11" strokeDasharray="2 3" strokeWidth="1.4"/>
        <path d="M68 8l6 6m0-6-6 6" stroke="var(--poppy)" strokeWidth="2.8" />
        <path d="M3 11Q13 8 14 16Q14 22 6 22Q-3 21 3 11ZM87 12C77 11 79 22 86 22C96 22 97 12 87 12" fill={fills.summit}/>
      </g>}
    </g>
  </svg>;
}

/** Shared pen marks let the skyline, map and stationery use the same drawing scale. */
export function PencilDefs() {
  return <svg width="0" height="0" aria-hidden className="pencil-defs">
    <defs>
      <pattern id="pencil-hatch" width="17" height="36" patternUnits="userSpaceOnUse" patternTransform="rotate(41)">
        <path d="M1 0L2 32M5 10L5 36M11 0L9 23M14 4L14 35" stroke="currentColor" fill="none" strokeWidth="1.6" opacity=".28"/>
      </pattern>
      <pattern id="pencil-dots" width="9" height="9" patternUnits="userSpaceOnUse">
        <circle cx="3" cy="4" r="1.45" fill="currentColor" opacity=".24" stroke="none" />
      </pattern>
      <filter id="wobble" x="-4%" y="-5%" width="108%" height="110%" colorInterpolationFilters="sRGB">
        <feTurbulence type="fractalNoise" baseFrequency=".07" numOctaves="3" result="grain" />
        <feDisplacementMap in="SourceGraphic" in2="grain" scale="2.8" xChannelSelector="R" yChannelSelector="B"/>
      </filter>
      <g id="cloud">
        <path d="M1 42Q-4 25 19 25C17 6 37 2 48 12C61-10 94 1 91 24Q113 16 117 39Q64 44 1 42Z" fill="var(--color-sheet)"/>
        <path d="M4 39l12-9-6 9 11-9-3 8 8-5m55 5 12-8-5 8 12-7-5 6 11-4" stroke="var(--periwinkle)" strokeWidth="3"/>
        <path d="M36 48l34-1m11-1h12" strokeWidth="1.5"/>
      </g>
      <g id="pine">
        <path d="M-2-18C-29-14-10-112-2-118C8-120 24-16-2-18Z" fill="var(--leaf)"/>
        <path d="M-8-24l14-15-15 8 17-19-18 11 17-17-13 7 15-16-14 9 13-18-11 8 9-17-8 8 6-13" strokeWidth="2" opacity=".55"/>
        <path d="M0 0L-2-65"/>
      </g>
      <g id="home">
        <path d="M0 0l2-33 48-3 15-17 12 18 1 34Z" fill="var(--color-sheet)"/>
        <path d="M-6-30L11-54L64-56L48-32ZM64-56l16 24" fill="var(--poppy)"/>
        <path d="M1-34L46-35L60-54H12Z" fill="url(#pencil-hatch)" color="var(--color-sheet)" stroke="none"/>
        <path d="M19-43l-1-18 9-1v19M47-30l1 29M76-34L64-51 52-32" fill="var(--color-page)"/>
        <path d="M7-23l10-1v10H7zM30-24l9 1v9H30ZM57-2l1-19h10V0" fill="var(--periwinkle)"/>
        <path d="M2-5l41-3M2-1l35-3" stroke="var(--periwinkle)" strokeWidth="3"/>
      </g>
      <g id="grass">
        <path d="M-11 0l-7-8m13 6-6-13M0-1l2-18M5-2l7-11m-1 12 7-4"/>
      </g>
      <g id="daisy">
        <path d="M0 0Q13-43-9-90M4-12Q27-18 33-38Q12-36 4-12M5-31Q-10-57-24-51Q-17-31 5-31" fill="var(--leaf)"/>
        <path d="M6-13l20-19M1-35l-17-11" strokeWidth="1.1"/>
        <g transform="translate(-9 -90)">
          <path d="M0-6C-21-48 12-50 6-9C25-47 47-23 10-4C45-11 49 17 8 6C40 28 9 42 3 9C-10 50-34 25-8 5C-44 28-55-6-9-2C-46-14-27-40 0-6Z" fill="var(--color-page)"/>
          <ellipse rx="12" ry="9" fill="var(--butter)" transform="rotate(-24)"/>
          <path d="M-8 3l7-8-3 10 9-12-3 10 5-5" stroke="var(--tangerine)" strokeWidth="2.2"/>
        </g>
      </g>
    </defs>
  </svg>;
}

/** Use the same curve for the dashed trail, its reveal mask, and the plane's flight. */
export function Plane() {
  const trail = useId();
  const route = "M2 80C45 106 105 93 106 59C107 34 70 44 79 68C91 102 141 71 165 48";
  return <svg className="sky-plane" aria-hidden viewBox="0 0 242 115" fill="none" strokeWidth="2.2">
    <mask id={trail}>
      <path className="flight-trace" stroke="white" strokeWidth="6" pathLength="1" d={route}/>
    </mask>
    <path strokeDasharray="6 7" d={route} mask={`url(#${trail})`}/>
    <g className="paper-plane" style={{ "--route": `path("${route}")` } as CSSProperties}>
      <path d="M149 34L225 7L192 62L180 50L168 62L165 42Z" fill="var(--color-sheet)"/>
      <path d="M149 34L225 7L165 42Z" fill="var(--poppy)"/>
      <path d="M165 42L225 7L173 48L168 62ZM168 62L173 48L180 50Z" fill="var(--periwinkle)" />
      <path d="M228 4l7-3m-4 10 9 1m-12 6 4 4M173 48l19 14" strokeWidth="1.5"/>
    </g>
  </svg>;
}

/** A continuous pencil panorama. The characters live above it as tappable HTML controls. */
export function Hills() {
  return <svg className="hills" viewBox="0 0 1440 340" fill="none" aria-hidden strokeWidth="2.4">
    <g className="clouds">
      <use href="#cloud" transform="translate(78 35) scale(.85)"/>
      <use href="#cloud" transform="translate(1120 68) scale(.59)"/>
      <use href="#cloud" transform="translate(1368 0) scale(1.05)"/>
      <path stroke="currentColor" d="M294 69q12-3 18 9 6-16 18-15m15-21q9-3 14 5 3-9 12-9m619 41q9-2 14 6 4-11 14-9"/>
    </g>
    <g filter="url(#wobble)">
      <g fill="var(--color-sky)">
        <path id="far-bank" d="M-14 151Q115 83 336 189Q470 127 628 205Q841 121 1015 183Q1155 117 1220 152Q1361 65 1450 94V350H-14Z"/>
      </g>
      <use href="#far-bank" fill="url(#pencil-dots)" />
      <path d="M-11 166Q101 113 213 148M358 193Q463 146 547 181M1204 169Q1343 88 1467 112" stroke="var(--periwinkle)" strokeWidth="5"/>
      <path id="far-field" d="M-12 203Q136 138 301 185T559 204Q678 163 901 198Q968 210 1079 182C1233 135 1357 199 1460 138V350H-12Z" fill="var(--field)"/>
      <path d="M-10 222Q110 154 245 187L112 231M1028 205Q1154 154 1263 181L1140 219M1290 199l181-54v54" color="var(--leaf)" stroke="none" fill="url(#pencil-hatch)"/>
      <g transform="translate(149 180) rotate(-3)">
        <use href="#pine" x="-38" y="10"/><use href="#pine" transform="translate(-16 6) scale(.71)"/>
        <use href="#home" transform="translate(1 2) scale(1.12)"/>
        <use href="#home" transform="translate(104 16) scale(.68)"/>
        <path d="M27-75C19-89 41-83 32-103M35-73C34-79 47-85 40-93" strokeWidth="1.65"/>
      </g>
      <g transform="translate(1265 178)">
        <use href="#pine" transform="translate(-21 2) scale(.82)"/><use href="#pine" x="6" y="3"/>
        <use href="#home" transform="translate(91 7) scale(-.95 .95)"/>
        <use href="#pine" transform="translate(114 -5) scale(.7)"/>
      </g>
      <path d="M-4 179Q167 133 392 231Q641 174 903 233C1123 231 1334 119 1453 176V352H-4Z" fill="var(--mint)"/>
      <path d="M-7 185Q148 151 355 222L284 245L-5 236M1100 224Q1304 145 1449 173L1448 288Z" color="var(--leaf)" fill="url(#pencil-hatch)" stroke="none"/>
      <path d="M273 202l105 47m-92-39-3 19m28-10-4 19m26-8-4 20m26-11-3 13M270 211l93 42" />
      <path d="M-12 231Q122 184 298 230C411 260 514 205 640 227C775 247 863 219 972 208C1128 189 1260 290 1450 210V350H-12Z" fill="var(--field)"/>
      <path d="M-4 242Q140 187 311 239L240 277L-5 303M824 258Q970 181 1135 235L1080 257M1280 268L1454 214V291" fill="url(#pencil-hatch)" color="var(--leaf)" stroke="none"/>
      <path d="M-8 267C137 221 288 276 449 267C633 253 698 234 819 250C960 273 1162 286 1451 239V354H-8Z" fill="var(--lemon)"/>
      <path d="M-8 280Q86 240 244 270L47 327H-8ZM295 296L472 268L360 314M660 264Q795 234 908 269L732 291M1100 292L1450 241V322Z" fill="url(#pencil-hatch)" color="var(--tangerine)" stroke="none"/>
      <path d="M-8 311Q143 266 278 301Q392 319 507 290Q608 267 797 296C1019 332 1239 248 1448 290V360H-8Z" fill="var(--color-page)"/>
      <path d="M-2 315Q73 287 163 289M343 313Q430 311 505 295M1126 297Q1276 267 1390 287" stroke="var(--butter)" strokeWidth="3"/>
      {[[28,216],[306,277],[197,238],[401,296],[571,268],[770,299],[871,274],[994,300],[1064,238],[1235,281],[1393,238],[682,256],[1180,206]].map(([x,y],i) =>
        <use key={x} href="#grass" transform={`translate(${x} ${y}) scale(${i%2 ? .83 : .57})`}/>)}
      <use href="#daisy" transform="translate(17 302) rotate(-8) scale(1.22)"/>
      <use href="#daisy" transform="translate(48 298) rotate(25) scale(.85)"/>
      <use href="#daisy" transform="translate(221 290) rotate(18) scale(.54)"/>
      <use href="#daisy" transform="translate(563 278) rotate(-10) scale(.52)"/>
      <use href="#daisy" transform="translate(847 289) rotate(22) scale(.4)"/>
      <use href="#daisy" transform="translate(1153 284) rotate(-15) scale(.65)"/>
      <use href="#daisy" transform="translate(1291 274) rotate(23) scale(1.37)"/>
      <use href="#daisy" transform="translate(1280 275) rotate(-22) scale(.86)"/>
      <use href="#daisy" transform="translate(1410 282) rotate(13) scale(.7)"/>
    </g>
  </svg>;
}

/** A mountain stamp for the travel preference postcard. */
export function Stamp() {
  return <svg aria-hidden viewBox="0 0 116 140" className="stamp" fill="none" strokeWidth="2">
    <path d="M3 4H112V136H3Z" fill="var(--color-sky)" strokeDasharray="4 4"/>
    <path d="M10 11H105V129H10Z"/>
    <circle cx="74" cy="42" r="20" fill="var(--butter)"/>
    <path d="M10 100L45 40L74 81L87 65L105 89V128H10Z" fill="var(--periwinkle)"/>
    <path d="M28 69L45 40L63 65L49 60L43 67L40 61Z" fill="var(--color-page)"/>
    <path d="M10 102Q47 76 105 95V128H10Z" fill="var(--mint)"/>
    <use href="#pine" transform="translate(31 115) scale(.4)"/>
    <use href="#pine" transform="translate(42 116) scale(.28)"/>
    <path d="M67 111q20-7 39 0m-39 7q20-7 39 0" />
  </svg>;
}
