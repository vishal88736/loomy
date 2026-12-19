"use client";

/** Introduce Loomy through the Meadow characters and their interactive examples. */
import Link from "next/link";
import { useState } from "react";
import { ArrowDown, ArrowRight, ArrowUpRight, ChevronDown, Menu, Plus, X } from "lucide-react";
import { Doodle, Hills, PencilDefs, Plane } from "./art";
import { ProductTour } from "./features";
import { PromptBook } from "./examples";
import { useMeadowMotion } from "./motion";
import "./home.css";
import "./tour.css";
import "./features.css";
import "./motion.css";

const bots = [
  { id: "mango", name: "Inbox", job: "Sort my inbox",
    description: "Pull together your inbox, Slack mentions and calendar. Your bot can flag what needs an answer and show you a draft to review.",
    prompt: "What needs a reply this morning?",
    reply: "Mira needs a headcount for pottery this weekend. Everyone else has confirmed. Shall I draft a reply for six?",
    action: "Draft a reply", result: "Here’s a draft for you to review. “Hi Mira, all six of us are in for Saturday. See you there!”" },
  { id: "marigold", name: "Research", job: "Check for updates",
    description: "Give a bot a recurring job in plain language. It can check a site on a schedule and leave the result in chat, even with your laptop closed.",
    prompt: "Check the ceramics studio every Friday for weekend classes.",
    reply: "The Saturday wheel class just opened up. There are six spots left. Want to see the schedule?",
    action: "Show the details", result: "Saturday, 11 am to 1 pm. Clay and firing are included. The booking page is open for you to review." },
  { id: "summit", name: "Travel", job: "Plan a trip",
    description: "Tell your travel bot how you like to get around. It can use your preferences to compare routes and build an itinerary around your train home.",
    prompt: "Find a quiet weekend near Bengaluru. No car, please.",
    reply: "How about Mysuru by train? You could walk the old market on Saturday and visit the lake on Sunday.",
    action: "Plan Sunday", result: "Start with a walk at Kukkarahalli Lake, then stop for dosa in Vontikoppal. I’d leave the afternoon open for the train home." },
] as const;

const repository = "https://github.com/vishal88736/loomy";

const questions = [
  ["What’s a Loomy bot?", "It’s an always-on personal assistant with a job you choose. Make one bot for your inbox and another for weekend trips. Each has its own chat, instructions and schedule."],
  ["How do I get started?", "Sign in, create a bot and give it a name. Type or dictate your first request. Try “Find a pottery class near me this weekend and check if there’s room for two.”"],
  ["Do I have to keep Loomy open?", "You can close the tab. Your bots keep working and scheduled tasks run when they’re due. Open the conversation to see what happened."],
  ["How do I give a bot a recurring job?", "Tell it what to do and when, like “Check the studio timetable every Friday morning.” Tap the bot’s name in chat to see or pause its schedules."],
  ["Which apps can I connect?", "Open Apps to see what’s available. Connect Gmail and your bot can check your inbox and prepare replies. You approve each draft before it’s saved. The app examples here use sample data."],
  ["What does my bot remember?", "Each bot has its own chat history. It can refer back to earlier messages when you ask a follow-up. Save preferences like “I prefer trains” in the bot’s instructions so they apply to future trips."],
  ["Can I see what my bot is doing?", "Open the bot’s screen to watch it browse. You can take control, make a change and hand it back. When a bot asks for your approval, you can accept or decline in chat."],
  ["Is Loomy open source?", <>Yes. Loomy runs on Rivet Actors and uses open-weight models. <a href={repository} className="underline">Read the source</a> or follow the setup guide to run your own copy.</>],
] as const;

function Brand() {
  return <a href="#top" className="home-brand"><span aria-hidden />Loomy</a>;
}

function Start() {
  return <Link className="home-start" href="/sign-in">Get started <ArrowRight size={20} /></Link>;
}

function Navigation() {
  const [open, setOpen] = useState(false);
  return <header className="home-nav" onKeyDown={e => { if (e.key === "Escape") setOpen(false); }}>
    <Brand />
    <button className="home-menu" type="button" aria-label={open ? "Close menu" : "Open menu"} aria-controls="home-links" aria-expanded={open} onClick={() => setOpen(!open)}>
      {open ? <X /> : <Menu />}
    </button>
    <nav aria-label="Main" id="home-links" data-open={open} onClick={() => setOpen(false)}>
      <a href="#bots">Meet the bots</a>
      <a href="#features">Features</a>
      <a href="#demo">Try Loomy</a>
      <a href="#ideas">Use cases</a>
      <a href="#faq">FAQ</a>
      <a href={repository} className="home-source" target="_blank" rel="noopener noreferrer">
        GitHub <ArrowUpRight aria-hidden size={17}/>
      </a>
    </nav>
  </header>;
}

function Underline({ children }: { children: string }) {
  return <span className="hand-line">{children}
    <svg viewBox="0 0 245 22" preserveAspectRatio="none" aria-hidden>
      <path d="M2 15C55 1 179-2 243 10Q244 14 237 14C169 6 75 9 5 20Z"/>
      <path d="M22 21Q107 5 223 16Q88 10 22 21Z"/>
    </svg>
  </span>;
}

/** Each example is a self-contained, scripted exchange. Nothing is sent to a provider. */
function Exchange({ index }: {index: number}) {
  const bot = bots[index];
  const [answered, setAnswered] = useState(false);
  return <div className="home-exchange">
    <div className="exchange-top"><Doodle bot={bot.id}/><strong>{bot.name}</strong><span>Example chat</span></div>
    <p className="from-you">{bot.prompt}</p>
    <p className="from-bot">{bot.reply}</p>
    <div aria-live="polite">{answered && <p className="from-bot reply">{bot.result}</p>}</div>
    <button className="home-reply" onClick={() => setAnswered(!answered)}>
      {answered ? "Start over" : bot.action} <ArrowRight size={17} />
    </button>
  </div>;
}

function Day({ index, choose }: { index: number; choose: (n: number) => void }) {
  return <section className="home-section day" id="how">
    <div>
      <h2>A day with Loomy</h2>
      {bots.map((bot, i) => <div className="day-part" key={bot.id}>
        <button aria-expanded={index === i} onClick={() => choose(i)}>
          <span>{["8 am","Noon","6 pm"][i]}</span>{bot.job}<ChevronDown size={19}/>
        </button>
        {index === i && <p>{bot.description}</p>}
      </div>)}
    </div>
    <Exchange key={index} index={index}/>
  </section>;
}

function Meadow() {
  const [night, setNight] = useState(false);
  const [index, choose] = useState(0);
  const [flights, launch] = useState(0);
  return <>
    <div className="meadow-sky" data-night={night}>
      <Navigation />
      <div className="meadow-lead">
        <button className="home-sun" aria-label="Toggle night sky" aria-pressed={night} onClick={() => setNight(!night)}>
          <span className="sun-face"/>
          <svg aria-hidden viewBox="0 0 110 110" fill="var(--lemon)" strokeWidth="2">
            <path d="M56 9C6 38 56 101 97 64C89 115 11 107 12 54Q14 13 56 9Z"/>
            <path d="M27 58v7m12-5v7m-11 5q4 5 8 1" strokeWidth="3"/>
            <path d="M78 10l4 12 12 4-12 3-4 13-4-12-11-4 11-3Z"/>
          </svg>
        </button>
        <button aria-label="Fly the paper plane" className="home-plane" onClick={() => launch(flights+1)}>
          <span key={flights} className={flights ? "flying" : ""}><Plane /></span>
          {flights > 0 && <small key={`message-${flights}`}>{["Special delivery!", "Air mail!", "One more loop?"][(flights-1)%3]}</small>}
        </button>
        <h1>Your own little<br/>team of <Underline>bots.</Underline></h1>
        <p>Open source, fast alternative to Grok bot.</p>
        <div className="home-actions"><Start/><a className="how-link" href="#demo">Try the demo <ArrowDown size={17}/></a></div>
      </div>
      <div className="panorama" id="bots">
        <Hills />
        {bots.map((bot,i) => <a key={bot.id} href="#how" onClick={() => choose(i)} className={`field-bot ${bot.id}`} aria-label={`Try the ${bot.name} bot`}>
          <span>{bot.job}</span><Doodle bot={bot.id} working/>
        </a>)}
      </div>
    </div>
    <ProductTour />
    <Day index={index} choose={choose} />
    <section className="home-section routine">
      <div className="routine-art" aria-hidden>
        <Doodle bot="mango" working />
        <div className="routine-page">
          <strong>Morning brief</strong>
          <span>Weekdays at 8 am</span>
          <div>{["M", "T", "W", "T", "F", "S", "S"].map((day, i) => <span key={i}>{day}</span>)}</div>
        </div>
      </div>
      <div><h2>And tomorrow?</h2>
        <p>Tell your inbox bot, “Do this every weekday at eight.” Your morning brief will be waiting in chat, even if you sleep in.</p>
        <p>Going on holiday? Tap the bot’s name to pause the schedule.</p>
      </div>
    </section>
  </>;
}

function Questions() {
  return <section className="home-section questions" id="faq">
    <h2>Curious about Loomy?</h2>
    <div>{questions.map(([q,a]) => <details key={q}>
      <summary>{q}<Plus aria-hidden size={21}/></summary>
      <p>{a}</p>
    </details>)}</div>
  </section>;
}

export function HomePage() {
  const root = useMeadowMotion();
  return <main ref={root} className="loomy-home" id="top">
    <PencilDefs/>
    <Meadow/>
    <PromptBook/>
    <Questions/>
    <footer className="home-close">
      <span className="sun-face"/>
      <p>What’s on your list?</p>
      <Start/>
      <a href="#top">Back to top ↑</a>
    </footer>
  </main>;
}
