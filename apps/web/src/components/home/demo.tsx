"use client";

/** A self-contained inbox with the same decisions and avatars as signed-in chat. */
import { useRef, useState, type CSSProperties } from "react";
import { ArrowRight, ArrowUp, CalendarClock, ChevronDown, LayoutGrid, Menu, Monitor, RotateCcw, X } from "lucide-react";
import type { QuestionAnswer } from "@/lib/contracts";
import { BotAvatar, suggestedAvatar } from "../bot-avatar";
import { BotPortrait, Landscape } from "../loomy-art";
import { ApprovalCard, QuestionCard } from "../chat-decisions";
import { Switch } from "../ui/switch";
import { Dialog } from "radix-ui";
import { Button } from "../ui/button";
import { Cinema } from "./examples";

type Scenario = {
  name: string;
  avatar: number;
  request: string;
  task: string;
  when: string;
  decision: { draft: string; summary: string } | {
    question: string;
    multiple?: boolean;
    replies: Record<string, string>;
  };
  followUp: string;
  result: string;
};

const scenarios: Scenario[] = [
  {
    name: "Inbox", avatar: 2, task: "Morning brief", when: "Weekdays at 8 am",
    request: "Give me a quick brief before I start work.",
    decision: {
      question: "What should the morning brief include?", multiple: true,
      replies: {
        "Gmail replies": "Mira needs a headcount for Saturday’s pottery class by noon.",
        "Slack mentions": "Kavya needs your feedback on the book cover in #design by 4 pm.",
        "Google Calendar": "Your portfolio review starts at 3 pm. Bring the colour study.",
      },
    },
    followUp: "Make it a morning checklist", result: "Here’s your list for today.",
  },
  {
    name: "Writing buddy", avatar: 3, task: "Review draft replies", when: "Weekdays at noon",
    request: "Tell Mira all six of us can make it on Saturday. Save it as a draft.",
    decision: {
      summary: "Save a draft in Gmail for Mira?",
      draft: "Hi Mira, all six of us are in for the pottery class. Should we bring aprons? See you on Saturday!",
    },
    followUp: "Show a shorter version", result: "Hi Mira, all six of us are in for Saturday. See you then!",
  },
  {
    name: "Job scout", avatar: 0, task: "Check careers pages", when: "Mondays at 9 am",
    request: "Find a few product design roles that match my portfolio.",
    decision: {
      question: "Which roles should I look at first?",
      replies: {
        "Remote in India": "Paper Kite is hiring a remote designer for its drawing tools. Lead with your illustration editor.",
        "Small teams in Bengaluru": "Field Notes needs a first designer in Bengaluru. Your research on field interviews fits the brief.",
        "Design systems": "Typeset needs a designer to build accessible components. Your colour contrast study is a good match.",
      },
    },
    followUp: "Help me prepare", result: "Bring one project from early sketch to launch. Which design decision changed after you watched someone use it?",
  },
  {
    name: "Travel planner", avatar: 1, task: "Check weekend fares", when: "Fridays at 5 pm",
    request: "We have four hours in Mysuru before the train. Plan one stop.",
    decision: {
      question: "What sounds good today?",
      replies: {
        "A quiet walk": "Try a slow lap around Kukkarahalli Lake. Leave time for coffee before heading back.",
        "Something to eat": "Head to the old market for fruit and a box of Mysore pak to share on the train.",
        "Art and history": "Spend the afternoon at Jaganmohan Palace. Start with the paintings and skip the souvenir shops.",
      },
    },
    followUp: "Leave time for the train", result: "For a 6 pm train, leave your last stop by 4.30 pm. That gives you an hour to get back and half an hour to find your platform.",
  },
  {
    name: "Book club", avatar: 4, task: "Suggest a short read", when: "Sundays at 10 am",
    request: "Pick a classic I can finish before our next book club.",
    decision: {
      question: "What are you in the mood for?",
      replies: {
        "A mystery": "Try The Red-Headed League by Arthur Conan Doyle. An oddly paid job is the first clue.",
        "Something funny": "Try The Open Window by Saki. A visitor, a very convincing story and a perfectly timed return.",
        "A little adventure": "Try The Most Dangerous Game by Richard Connell. A shipwreck leads to a dangerous invitation.",
      },
    },
    followUp: "Give me a discussion starter", result: "At what point did you stop trusting the first version of events? Pick a line that made you look twice.",
  },
  {
    name: "Study partner", avatar: 5, task: "Send a practice question", when: "Daily at 6 pm",
    request: "Quiz me on Spanish before my trip. One question at a time.",
    decision: {
      question: "How would you ask for the bill?",
      replies: {
        "La carta, por favor": "Almost. La carta is the menu. For the bill, say “La cuenta, por favor.”",
        "La cuenta, por favor": "Exactly! La cuenta is the bill. Add gracias when it arrives.",
        "Agua, por favor": "That gets you water. Try “La cuenta, por favor” for the bill.",
      },
    },
    followUp: "Help me remember", result: "Cuenta sounds like count. Picture the waiter counting up the total at your table.",
  },
];

type Progress = {
  answer?: QuestionAnswer;
  approved?: boolean;
  followedUp?: boolean;
  paused?: boolean;
  checked?: number[];
};

/** The selection determines the reply. Custom text stays on the device. */
function response(scene: Scenario, progress: Progress) {
  if ("draft" in scene.decision) {
    if (progress.approved === undefined) return;
    return progress.approved ? "Draft saved for review. Nothing was sent." : "I left the reply here in chat. No draft saved.";
  }
  if (!progress.answer) return;
  const { replies } = scene.decision;
  const lines = progress.answer.choices.map(choice => replies[choice]);
  if (progress.answer.custom) lines.push("Your note: " + progress.answer.custom);
  return lines.join("\n");
}

function Conversation({ scene, progress, update, next }: {
  scene: Scenario; progress: Progress; update: (change: Progress) => void; next: () => void;
}) {
  const { decision } = scene;
  const result = response(scene, progress);
  const messages = useRef<HTMLDivElement>(null);
  const checklist = progress.answer && "multiple" in decision ?
    [...progress.answer.choices.map(choice => decision.replies[choice]), progress.answer.custom].filter(Boolean) : [];
  function followUp() {
    update({ followedUp: true });
    requestAnimationFrame(() => {
      const box = messages.current;
      if (box) box.scrollTop = box.scrollHeight;
    });
  }
  return <>
    <div className="tour-messages" ref={messages}>
      <div className="is-user"><p className="chat-bubble">{scene.request}</p></div>
      {"draft" in decision ?
        <ApprovalCard approval={{
          id: "example", runId: "example", summary: decision.summary, preview: decision.draft,
          status: progress.approved === undefined ? "pending" : progress.approved ? "approved" : "denied",
        }} decide={async approved => update({ approved })}/> :
        <QuestionCard item={{
          id: "example", question: decision.question, options: Object.keys(decision.replies), multiple: !!decision.multiple,
        }} active answer={progress.answer} submit={async answer => update({ answer })}/>}
      <div aria-live="polite" className="tour-results">
        {result && <div className="is-assistant"><p className="chat-bubble">{result}</p></div>}
        {progress.followedUp && <>
          <div className="is-user"><p className="chat-bubble">{scene.followUp}</p></div>
          <div className="is-assistant"><div className="chat-bubble">{scene.result}
            {checklist.map((entry, i) =>
              <label key={i}><input type="checkbox" checked={progress.checked?.includes(i) ?? false} onChange={e =>
                update({ checked: e.target.checked ? [...(progress.checked ?? []), i] : progress.checked?.filter(n => n !== i) })
              }/>{entry}</label>)}
          </div></div>
        </>}
      </div>
    </div>
    {result && !progress.followedUp ?
      <button className="composer tour-compose" onClick={followUp}>{scene.followUp}<span><ArrowUp size={19}/></span></button> :
      <div className="tour-status">
        <span>{result ? "Caught up" : "Waiting for your response"}</span>
        <button onClick={next}>Next bot <ArrowRight size={16}/></button>
      </div>}
  </>;
}

/** Keep each bot’s answers and schedules independent when switching threads. */
export function Demo() {
  const [version, reset] = useState(0);
  const [index, setIndex] = useState(0);
  const [threads, setThreads] = useState<Record<number, Progress>>({});
  const [panel, setPanel] = useState<"list" | "chat" | "details" | "initial">("initial");
  const details = useRef<HTMLElement>(null);
  const scene = scenarios[index];
  const avatar = suggestedAvatar(scene.avatar);
  const progress = threads[index] ?? {};
  function select(i: number) {
    setIndex(i);
    setPanel("initial");
  }
  function update(change: Progress) {
    setThreads(all => ({ ...all, [index]: { ...all[index], ...change } }));
  }
  return <section className="tour" id="demo" aria-label="Interactive Loomy demo">
    <h2>Take Loomy for a spin</h2>
    <p>Answer a bot in chat, or tap its name to see its screen and schedules.</p>
    <div className="tour-frame">
      <div className="tour-caption">
        <span>Interactive demo · Sample data</span>
        <button onClick={() => { setThreads({}); select(0); reset(version + 1); }}><RotateCcw size={15}/> Reset</button>
      </div>
      <div className="tour-window" data-panel={panel} style={{ "--chat-avatar-color": avatar.color } as CSSProperties}>
        <div className="tour-list">
          <div className="tour-bar"><strong>Your bots</strong><button className="tour-mobile" aria-label="Close bot list" onClick={() => setPanel("chat")}><X size={19}/></button></div>
          {scenarios.map((item, i) => <button key={item.name} aria-pressed={index === i} aria-label={item.name} onClick={() => select(i)}>
            <BotAvatar avatar={suggestedAvatar(item.avatar)} size={42}/>
            <span><strong>{item.name}</strong><span>{response(item, threads[i] ?? {}) ?? item.request}</span></span>
          </button>)}
          <Landscape className="mt-auto w-full"/>
          <a className="tour-apps" href="#apps" onClick={() => setPanel("chat")}><LayoutGrid size={17}/> Apps</a>
        </div>
        <div className="tour-chat">
          <div className="tour-bar">
            <button className="tour-mobile" aria-label="Choose a bot" onClick={() => setPanel("list")}><Menu size={20}/></button>
            <button className="bot-title" aria-label={scene.name + " details"} onClick={() => setPanel(details.current?.offsetWidth ? "chat" : "details")}>
              <BotAvatar avatar={avatar} size={29} followPointer={false}/>{scene.name}<ChevronDown size={15}/>
            </button>
          </div>
          <Conversation key={version + "-" + index} scene={scene} progress={progress} update={update} next={() => select((index+1) % scenarios.length)}/>
        </div>
        <Dialog.Root modal={false}>
          <aside ref={details} aria-label="Bot details" className="tour-details">
            <button aria-label="Close bot details" onClick={() => setPanel("chat")}><X size={19}/></button>
            <BotPortrait><BotAvatar avatar={avatar} size={78}/></BotPortrait>
            <strong>{scene.name}</strong>
            <h4>Schedules</h4>
            <p>Ask your bot in chat to create or edit schedules.</p>
            <div className="tour-schedule">
              <CalendarClock size={17}/>
              <div>{scene.task}<span>{progress.paused ? "Paused" : scene.when}</span></div>
              <Switch aria-label={scene.task} checked={!progress.paused} onCheckedChange={on => update({ paused: !on })}/>
            </div>
            <h4>Screen</h4>
            <Dialog.Trigger asChild>
              <Button variant="outline" className="w-full justify-start"><Monitor/> See bot’s screen</Button>
            </Dialog.Trigger>
          </aside>
          <Cinema key={version + "-" + index} bot={scene.name}/>
        </Dialog.Root>
      </div>
    </div>
  </section>;
}
