"use client";

/** The illustrated overview and sample app pairings share one catalog of local icons. */
import Image from "next/image";
import { useState } from "react";
import { ArrowDownRight, Check, Mic, Repeat2, RotateCcw, Search } from "lucide-react";
import { Doodle, Plane, Stamp } from "./art";
import { Demo } from "./demo";

// Public app icons from https://logos.composio.dev/api/{toolkit}, served locally.
const apps = {
  slack: "Slack", linear: "Linear", googlecalendar: "Google Calendar", notion: "Notion",
  googledrive: "Google Drive", googlesheets: "Google Sheets", gmail: "Gmail", figma: "Figma",
};
type App = keyof typeof apps;
const appIds = Object.keys(apps) as App[];
const examples: Record<App, { partner: App; ask: string; reply: string; action: string; done: string }> = {
  slack: {
    partner: "linear", ask: "Turn the bug reports in #feedback into Linear issues. Combine duplicates.",
    reply: "Three people reported the same broken export. I’ve grouped their steps and screenshots into one issue.",
    action: "Create issue", done: "Added to Linear as APP-42, “CSV export stops after the first row”.",
  },
  linear: {
    partner: "slack", ask: "Write a Friday update for #team from our completed Linear issues.",
    reply: "This week we fixed CSV exports and made the order history easier to search. Next up, saved filters.",
    action: "Share update", done: "Posted the recap in #team with links to both issues.",
  },
  googlecalendar: {
    partner: "notion", ask: "Check my next meeting and pull the open questions from our last notes.",
    reply: "Your 2 pm design review is about the new checkout. The team still needs to decide where to show delivery fees.",
    action: "Make an agenda", done: "Drafted a Notion agenda with the fee question first and ten minutes for feedback.",
  },
  notion: {
    partner: "googlecalendar", ask: "Find some time this week to finish the project briefs in Notion.",
    reply: "You have two unfinished briefs. Thursday from 10 to 11.30 am is free, with a break before your next call.",
    action: "Block that time", done: "Added a focus block on Thursday with both briefs linked in the calendar event.",
  },
  googledrive: {
    partner: "gmail", ask: "Find the latest deck in Drive and draft an email for the workshop guests.",
    reply: "I found the revised deck. My draft includes a link to the slides and the list of materials for tomorrow.",
    action: "Save draft", done: "The draft is ready for you in Gmail. Nothing sent.",
  },
  googlesheets: {
    partner: "slack", ask: "Check the volunteer rota in Sheets. Which shifts still need someone?",
    reply: "The Saturday welcome desk needs two people from 9 to 11 am. Every other shift is covered.",
    action: "Ask in #volunteers", done: "Shared the Saturday shift in #volunteers with the sign-up link.",
  },
  gmail: {
    partner: "googlesheets", ask: "Add the receipts from my trip to the expenses sheet. Skip anything already there.",
    reply: "The train fare was already in the sheet. I found two new receipts for the guesthouse and the taxi.",
    action: "Add two rows", done: "Added both receipts to the Mysuru tab with links back to the emails.",
  },
  figma: {
    partner: "linear", ask: "Which comments on the mobile designs still need work?",
    reply: "The team resolved the spacing feedback. Two comments still mention small text on the payment screen.",
    action: "Make a Linear issue", done: "Added a typography issue with links to the two Figma comments.",
  },
};

function AppIcon({ id }: { id: App }) {
  return <Image unoptimized src={`/art/apps/${id}.svg`} width={48} height={48} alt="" />;
}

/** Small discoveries on the cards stay separate from the tour's simulated actions. */
function Features() {
  const [late, setLate] = useState(false);
  const [recall, setRecall] = useState(false);
  const [dictated, setDictated] = useState(false);
  return <section className="features home-section" id="features" aria-label="Loomy features">
    <h2>Leave it with Loomy</h2>
    <div className="bento">
      <a className="crew" href="#demo">
        <ArrowDownRight/>
        <strong>Long-running tasks</strong><span>Ask for a shortlist of jobs. Your bot keeps searching after you close your laptop.</span>
        <div className="crew-stage" aria-hidden>
          <Doodle bot="mango" working/><Doodle bot="marigold" working/><Doodle bot="summit" working/>
        </div>
      </a>
      <button className="memory-tile" aria-pressed={recall} onClick={() => setRecall(!recall)}>
        <Repeat2/>
        <strong>Memory</strong><span>{recall ? "Next trip? Your bot checks trains first." : "Each bot uses past chats and saved preferences."}</span>
        <span className="memory-note" aria-live="polite">
          <Stamp/>
          <span>{recall ? "By rail, then!" : "I prefer trains."}</span>
        </span>
      </button>
      <a className="apps-tile" href="#apps">
        <ArrowDownRight/>
        <strong>Connected apps</strong><span>Connect Gmail, Google Workspace apps, Slack, GitHub, and Notion when configured on the server, with approval-gated writes.</span>
        <div className="icon-fan" aria-hidden>
          {(["gmail","googlecalendar","googledrive","slack"] as const).map(id => <span key={id}><AppIcon id={id}/></span>)}
        </div>
      </a>
      <button className="routine-tile" aria-pressed={late} onClick={() => setLate(!late)}>
        <Repeat2/>
        <strong>On a schedule</strong><span>{late ? "Get an evening recap every day." : "Wake up to a daily inbox brief."}</span>
        <span className="alarm" aria-live="polite">
          <svg viewBox="0 0 166 65" fill="none" strokeWidth="2.6" aria-hidden>
            <path d="M29 54Q-4 36 19 12T59 19M110 17Q136-11 152 18T140 55" fill="var(--poppy)"/>
            <path d="M26 51Q15 21 56 13L105 12Q150 14 139 53Q84 -3 26 51Z" fill="var(--color-sheet)"/>
            <path d="M70 11V4H94V11M7 13L2 6M11 6L9 2M157 13L164 5M157 6L159 1"/>
          </svg>
          {late ? "6 pm" : "8 am"}
        </span>
      </button>
      <a className="browser-tile" href="#demo">
        <ArrowDownRight/>
        <strong>Web search and browsing</strong><span>Search for showtimes and browse the seating plan. Step in to pick your seats.</span>
        <div aria-hidden className="search-scene">
          <Search/><Plane/>
          <svg viewBox="0 0 242 60" fill="none" strokeWidth="2">
            <path d="M0 42Q62 3 125 39Q186-5 245 15V62H0Z" fill="var(--mint)"/>
            <path d="M0 57Q68 19 163 38T245 29V62H0Z" fill="var(--field)"/>
            <use href="#home" transform="translate(35 39) scale(.54)"/>
            <use href="#pine" transform="translate(28 44) scale(.38)"/>
            <use href="#pine" transform="translate(17 48) scale(.3)"/>
          </svg>
        </div>
      </a>
      <button className="voice-tile" aria-pressed={dictated} onClick={() => setDictated(!dictated)}>
        <Repeat2/>
        <strong>Voice dictation</strong><span>Speak your request, then edit it before sending.</span>
        <span className="voice-sample" aria-live="polite">
          <Mic size={23}/>
          {dictated ? "Check Friday fares." : <svg aria-hidden viewBox="0 0 144 48" strokeWidth="4">
            {[4, 9, 16, 7, 12, 24, 37, 21, 12, 6, 14, 31, 40, 24, 16, 7, 14, 21, 11, 5].map((height, i) =>
              <path key={i} d={`M${4 + 7*i} ${24-height/2}v${height}`}/>)}
          </svg>}
        </span>
      </button>
    </div>
  </section>;
}

/** A pairing demonstrates a complete workflow without authorizing any providers. */
function AppStories() {
  const [active, setActive] = useState<App>("slack");
  const [done, finish] = useState(false);
  const example = examples[active];
  return <section className="app-stories" id="apps" aria-label="App examples">
    <div className="app-intro">
      <h2>Put your apps<br/>to work</h2>
      <p>Pick an app to try a sample task. Server-configured connectors support Gmail, Google Drive/Docs/Sheets/Slides/Calendar/Meet/Photos/Tasks/Contacts/Forms/Chat, Slack, GitHub, and Notion (fixture/mocked locally; live OAuth verification pending); Linear and Figma examples below are sample previews.</p>
      <div className="app-shelf" role="group" aria-label="Pick an app">
        {appIds.map(id => <button key={id} aria-pressed={active === id} aria-label={apps[id]} title={apps[id]}
          onClick={() => { setActive(id); finish(false); }}>
          <AppIcon id={id}/>
        </button>)}
      </div>
    </div>
    <div className="app-example" aria-live="polite">
      <div><AppIcon id={active}/>{apps[active]} <span>+</span> <AppIcon id={example.partner}/>{apps[example.partner]}</div>
      <p key={example.ask}>{example.ask}</p>
      <p key={example.reply}>{example.reply}</p>
      {done && <p><Check size={18}/>{example.done}</p>}
      <button onClick={() => finish(!done)}>{done ? <><RotateCcw size={16}/> Replay example</> : example.action}</button>
      <small>Sample example · No accounts connected{(active === "linear" || active === "figma" || example.partner === "linear" || example.partner === "figma") ? " · Preview only" : ""}</small>
    </div>
  </section>;
}

export function ProductTour() {
  return <><Features/><Demo/><AppStories/></>;
}
