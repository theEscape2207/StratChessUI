import { useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import {
  appendTranscript,
  canHint,
  canResign,
  canTakeBack,
  capturedPieces,
  gamePgn,
  materialBalance,
  START_FEN,
  turn,
  type AnalysisUpdate,
  type EngineChoice,
  type GameState,
  type Score,
  type SearchUpdate,
  type TranscriptLine,
} from '@stratchess-ui/shared';
import { AnalyseButton } from './AnalyseButton.tsx';
import { Board } from './Board.tsx';
import { CopyTools } from './CopyTools.tsx';
import { EvalBar } from './EvalBar.tsx';
import { shownFeedback } from './feedback.ts';
import { GameOverDialog } from './GameOverDialog.tsx';
import { HintButton } from './HintButton.tsx';
import { gameOverText } from './gameover.ts';
import { nextEval } from './eval.ts';
import { MoveFeedback } from './MoveFeedback.tsx';
import { MoveList } from './MoveList.tsx';
import {
  FeedbackField,
  NewGameForm,
  LimitAndStartFields,
  useNewGameSettings,
} from './NewGameForm.tsx';
import { PairForm } from './PairForm.tsx';
import { PlayerStrip } from './PlayerStrip.tsx';
import {
  bestMoveInstead,
  boardAt,
  canPlayOn,
  gamePositions,
  lineEnding,
  liveBestMove,
  liveLine,
  moveScores,
  playInReview,
  reviewEval,
  shownMoves,
  sideLineBoard,
  stepTo,
  tryBestLine,
  tryEngineLine,
  verdictTally,
  type Place,
} from './review.ts';
import { BoardBadge } from './QualityBadge.tsx';
import { ResignButton, ResignPrompt } from './Resign.tsx';
import { SearchInfo } from './SearchInfo.tsx';
import { SideLinePanel } from './SideLinePanel.tsx';
import { StepButtons } from './StepButtons.tsx';
import { Suggestion } from './Suggestion.tsx';
import { materialLead, strengthLabel, stripChip } from './strip.ts';
import { Transcript } from './Transcript.tsx';
import { UndoButton } from './UndoButton.tsx';
import { useGameSocket, type Link } from './useGameSocket.ts';
import { useStoredFlag } from './useStoredFlag.ts';
import { VerdictTally } from './VerdictTally.tsx';
import { boardVerdict, plyVerdict } from './verdicts.ts';

const TOKEN_KEY = 'pairing-token';
const MORE_OPEN_KEY = 'more-open';
const SEARCH_LINE_KEY = 'search-line';
const REVIEW_ANALYSIS_KEY = 'review-analysis';

const LINK_STATUS: Record<Exclude<Link, 'connected'>, string> = {
  connecting: 'connecting',
  reconnecting: 'disconnected, reconnecting',
  replaced: 'opened in another tab',
};

/** The server holds a game until the browser replaces it, and saves it across its restarts. */
const GAME_SAFE_STATUS = 'disconnected, your game is safe, reconnecting';
const GAME_LOST_NOTICE = 'the server no longer has this game';

function describeEnd(game: GameState): string {
  if (game.reason) return `game over: ${game.reason}`;
  if (game.result === 'draw') return `game over: draw by ${game.termination}`;
  return `game over: ${game.result} wins by ${game.termination}`;
}

/**
 * Only what the strips' chips and the dialog cannot say: chips go stale without a connection, and
 * after a game say just "won", "lost", "draw" or "ended".
 */
function statusLine(link: Link, game: GameState | undefined, dialogOpen: boolean) {
  // A retry passes through "connecting", which on a dead network can outlast the wait between tries.
  const retrying = link === 'reconnecting' || link === 'connecting';
  if (retrying && game && game.phase !== 'over') {
    return { text: GAME_SAFE_STATUS, className: 'status' };
  }
  if (link !== 'connected') return { text: LINK_STATUS[link], className: 'status' };
  return game?.phase === 'over' && !dialogOpen
    ? { text: describeEnd(game), className: 'status result' }
    : undefined;
}

function sidebarTitle(game: GameState | undefined): string {
  if (!game) return 'New game';
  return game.phase === 'over' ? 'Game review' : `Play ${game.engineName}`;
}

/** Storage can be unavailable, as in some private windows; the browser then pairs every visit. */
function readToken(): string | undefined {
  try {
    return localStorage.getItem(TOKEN_KEY) ?? undefined;
  } catch {
    return undefined;
  }
}

function writeToken(token: string | undefined): void {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    // Paired for this page only.
  }
}

export function App() {
  const [token, setToken] = useState(readToken);
  const remember = (next: string | undefined) => {
    writeToken(next);
    setToken(next);
  };
  if (!token) {
    return (
      <main className="pair-screen">
        <PairForm onPaired={remember} />
      </main>
    );
  }
  return <Game token={token} onUnpaired={() => remember(undefined)} />;
}

/**
 * The engine's strip on the far side of the board and the human's on the near side. Without a game
 * their rows stay empty: the board must not move when one starts, as Chessground keeps its bounds
 * until a scroll or resize.
 */
function playerStrips(game: GameState | undefined) {
  if (!game) {
    return {
      engine: <div className="player-strip engine" />,
      human: <div className="player-strip human" />,
    };
  }
  const engineColor = game.humanColor === 'white' ? 'black' : 'white';
  const captured = capturedPieces(game.startFen, game.moves);
  const balance = materialBalance(game.fen);
  return {
    engine: (
      <PlayerStrip
        side="engine"
        name={game.engineIdName ?? game.engineName}
        detail={strengthLabel(game)}
        captured={captured[engineColor]}
        capturedColor={game.humanColor}
        lead={materialLead(balance, engineColor)}
        chip={stripChip(game, 'engine')}
      />
    ),
    human: (
      <PlayerStrip
        side="human"
        name="You"
        detail={game.humanColor}
        captured={captured[game.humanColor]}
        capturedColor={engineColor}
        lead={materialLead(balance, game.humanColor)}
        chip={stripChip(game, 'human')}
      />
    ),
  };
}

function Game({ token, onUnpaired }: { token: string; onUnpaired: () => void }) {
  const [engines, setEngines] = useState<EngineChoice[]>();
  // The host has an engine for the live search of a finished game.
  const [analysisHost, setAnalysisHost] = useState(false);
  const [game, setGame] = useState<GameState>();
  const [search, setSearch] = useState<SearchUpdate>();
  // Unlike the search, kept through the engine's turns until a new game.
  const [evalScore, setEvalScore] = useState<Score>();
  const [transcript, setTranscript] = useState<TranscriptLine[]>([]);
  const [notice, setNotice] = useState('');
  const [revision, setRevision] = useState(0);
  // Opened over a game in progress; with no game, or after one, the form shows anyway.
  const [formOpen, setFormOpen] = useState(false);
  // Whether this page saw the current game in play, so a game already over at load opens no dialog.
  const inPlay = useRef(false);
  const [gameOverOpen, setGameOverOpen] = useState(false);
  // From the tap until the server answers, so a double tap cannot take back two turns, nor a move
  // made meanwhile land on the rewound position.
  const [undoSent, setUndoSent] = useState(false);
  // From the tap until the server answers, as a hint can take a search to find.
  const [hintSent, setHintSent] = useState(false);
  const [resignAsked, setResignAsked] = useState(false);
  // Where GameReview is, in the finished game it was chosen in; the game's last move by default.
  const [review, setReview] = useState<{ gameKey: string; place: Place }>();
  const [moreOpen, setMoreOpen] = useStoredFlag(MORE_OPEN_KEY);
  const [searchLine, setSearchLine] = useStoredFlag(SEARCH_LINE_KEY);
  const [analyseOn, setAnalyseOn] = useStoredFlag(REVIEW_ANALYSIS_KEY);
  // The live search's latest line in review, whichever position it is about.
  const [liveSearch, setLiveSearch] = useState<AnalysisUpdate>();
  // One hello per connection, which a reconnect's request for the live search must follow.
  const [hellos, setHellos] = useState(0);
  const newGameButton = useRef<HTMLButtonElement>(null);
  const clearGame = () => {
    setGame(undefined);
    setSearch(undefined);
    setEvalScore(undefined);
    setFormOpen(false);
    setGameOverOpen(false);
    setUndoSent(false);
    setHintSent(false);
    setResignAsked(false);
    setReview(undefined);
    setLiveSearch(undefined);
  };
  const { link, stalled, send, retry } = useGameSocket(
    token,
    (msg) => {
      if (msg.type === 'hello') {
        setEngines(msg.engines);
        setAnalysisHost(msg.analysis === true);
        setHellos((n) => n + 1);
        if (game && !msg.hasGame) {
          clearGame();
          setTranscript([]);
          setNotice(GAME_LOST_NOTICE);
        }
        return;
      }
      if (msg.type === 'search') {
        setEvalScore((last) => nextEval(last, msg.info));
        return setSearch({ fen: msg.fen, info: msg.info });
      }
      if (msg.type === 'analysis') {
        // The server has answered, so an earlier refusal no longer stands.
        setNotice('');
        const { ply, fen, info, done } = msg;
        return setLiveSearch({ ply, fen, info, ...(done && { done }) });
      }
      if (msg.type === 'transcript') {
        const { lines, reset } = msg;
        return setTranscript((last) => appendTranscript(reset ? [] : last, lines));
      }
      if (msg.type === 'error') {
        setNotice(msg.reason);
        setUndoSent(false);
        setHintSent(false);
        // Redraw the last server position to undo the board's optimistic move.
        setRevision((r) => r + 1);
        return;
      }
      setNotice('');
      setUndoSent(false);
      setHintSent(false);
      // What the engine said was about moves that are gone. The server has forgotten it too.
      if (game && msg.game.moves.length < game.moves.length) {
        setSearch(undefined);
        setEvalScore(undefined);
      }
      setGame(msg.game);
      // The last search stays up until the engine starts on another position.
      const { phase, fen } = msg.game;
      if (phase === 'over' && inPlay.current) setGameOverOpen(true);
      if (phase === 'over') setResignAsked(false);
      inPlay.current = phase !== 'over';
      if (phase === 'thinking') setSearch((last) => (last?.fen === fen ? last : undefined));
    },
    onUnpaired,
  );
  const settings = useNewGameSettings(
    engines ?? [],
    (request) => {
      // Until the new game arrives, the old one's status must not pass for it.
      clearGame();
      // A start position that is already over ends the game in its first state.
      inPlay.current = true;
      send({ type: 'new-game', ...request });
    },
    // The reason shows beside the field, which a closed More would hide.
    () => setMoreOpen(true),
  );
  const humanColor = game?.humanColor ?? 'white';
  const pgn = useMemo(() => game && gamePgn(game, new Date()), [game]);

  const ready = engines !== undefined && link === 'connected';
  const playing = game !== undefined && game.phase !== 'over';
  const over = game?.phase === 'over';
  const formHidden = game !== undefined && !formOpen;
  const settingsShown = ready && !formHidden && engines.length > 0;

  const positions = useMemo(() => game && gamePositions(game.startFen, game.moves), [game]);
  const gameKey = game && `${game.startFen} ${game.moves.join(' ')}`;
  const last = game?.moves.length ?? 0;
  const place: Place = over && review && review.gameKey === gameKey ? review.place : { step: last };
  const { step, line } = place;
  const setPlace = (next: Place) => {
    if (gameKey) setReview({ gameKey, place: next });
  };
  const { fen, lastMove } = useMemo(() => {
    if (!game || !positions) return { fen: START_FEN, lastMove: undefined };
    return line ? sideLineBoard(positions, line) : boardAt(game, positions, step);
  }, [game, positions, step, line]);
  const ending = line && lineEnding(fen);
  // Replays the game, so once per game state or step rather than on each search line.
  const strips = useMemo(() => {
    if (!game) return playerStrips(undefined);
    const moves = line
      ? [...game.moves.slice(0, line.ply), ...shownMoves(line)]
      : game.moves.slice(0, step);
    return playerStrips({ ...game, moves, fen });
  }, [game, step, line, fen]);
  // What the game stored is about its own moves, so a side line shows none of it.
  const inGame = game && !line ? game : undefined;
  const feedback = useMemo(
    () => inGame && (over ? shownFeedback(inGame, step - 1) : shownFeedback(inGame)),
    [inGame, over, step],
  );
  const verdict = inGame && (over ? plyVerdict(inGame, step - 1) : boardVerdict(inGame));
  const judged = useMemo(
    () => (game && over ? { scores: moveScores(game), tally: verdictTally(game) } : undefined),
    [game, over],
  );
  // Not behind the game-over dialog, whose New game would wait for the engine to quit.
  const analysing = over && analyseOn && analysisHost && !gameOverOpen;
  const ply = line?.ply ?? step;
  const live = analysing ? liveLine(liveSearch, ply, fen) : undefined;
  // The live arrow is the best move from the position shown, the stored one the best instead of
  // the move that led to it.
  const bestMove = live
    ? liveBestMove(live)
    : over && inGame && positions
      ? bestMoveInstead(inGame, positions, step - 1)
      : undefined;
  const storedEval = over && inGame ? reviewEval(inGame, step - 1) : undefined;
  const reviewScore = ending?.termination === 'stalemate' ? { cp: 0 } : live?.info.score;
  const status = statusLine(link, game, gameOverOpen);
  // In play the human's side on their turn; in review whichever side is to move.
  const myTurn = link === 'connected' && game?.phase === 'human' && !undoSent;
  const reviewable = over && !gameOverOpen && canPlayOn(place);
  const movable = reviewable ? turn(fen) : myTurn ? humanColor : undefined;

  const tried = line && shownMoves(line).join(' ');
  const requestAnalysis = useEffectEvent(() => {
    if (link !== 'connected') return;
    send({ type: 'analyse', ply, ...(line && { line: shownMoves(line) }) });
  });
  // Again on each hello, once the server has said whether it still has the game.
  useEffect(() => {
    if (analysing) requestAnalysis();
  }, [analysing, ply, tried, hellos]);
  const toggleAnalysis = (on: boolean) => {
    setAnalyseOn(on);
    if (!on && link === 'connected') send({ type: 'analyse-stop' });
  };

  return (
    <main className="game">
      <EvalBar
        score={over ? (reviewScore ?? storedEval) : (game?.eval ?? evalScore)}
        mated={ending?.termination === 'checkmate' ? ending.winner : undefined}
        orientation={humanColor}
      />
      <div className="play">
        {strips.engine}
        <Board
          fen={fen}
          lastMove={lastMove}
          revision={revision}
          orientation={humanColor}
          movable={movable}
          hint={playing ? game.hint : undefined}
          bestMove={bestMove}
          onMove={(uci) => {
            if (over) setPlace(playInReview(game.moves, place, fen, uci));
            else send({ type: 'move', uci });
          }}
        >
          {line && <div className="side-line-frame" />}
          {verdict && <BoardBadge {...verdict} orientation={humanColor} />}
          {gameOverOpen && game?.phase === 'over' && (
            <GameOverDialog
              {...gameOverText(game)}
              tally={judged?.tally}
              onClose={() => setGameOverOpen(false)}
              onNewGame={() => {
                setGameOverOpen(false);
                // Shown now, so its submit can take focus: the last settings stay, a rematch is one tap.
                flushSync(() => setFormOpen(true));
                newGameButton.current?.focus();
              }}
            />
          )}
        </Board>
        {strips.human}
        <div className="play-info">
          {status && (
            <p className={status.className} data-testid="status">
              {status.text}
            </p>
          )}
          {link === 'replaced' && (
            <button type="button" onClick={retry}>
              Play here
            </button>
          )}
          {stalled && (
            <button type="button" onClick={() => location.reload()}>
              Reload
            </button>
          )}
          {notice && (
            <p className="status notice" data-testid="notice">
              {notice}
            </p>
          )}
        </div>
      </div>
      <aside className="sidebar" aria-label="Game">
        <h2 className="sidebar-title">{sidebarTitle(game)}</h2>
        {line && positions && (
          <SideLinePanel
            fen={positions[line.ply]!}
            line={line}
            ending={ending}
            analyseOff={analysisHost && !analyseOn}
            onStep={(at) => setPlace(stepTo(place, at))}
            onBack={() => setPlace({ step })}
          />
        )}
        {playing && search && searchLine && <SearchInfo fen={search.fen} info={search.info} />}
        {live?.info.score && (
          <Suggestion
            label="Try the engine's line"
            onTry={
              reviewable && live.info.pv?.length
                ? () => setPlace(tryEngineLine(place, live))
                : undefined
            }
          >
            <SearchInfo fen={live.fen} info={live.info} />
          </Suggestion>
        )}
        {feedback && (
          <Suggestion
            label="Try the best move's line"
            onTry={
              reviewable && positions && feedback.best
                ? () => setPlace(tryBestLine(game, positions, place))
                : undefined
            }
          >
            <MoveFeedback feedback={feedback} />
          </Suggestion>
        )}
        <MoveList
          startFen={game?.startFen ?? START_FEN}
          moves={game?.moves ?? []}
          verdicts={game?.verdicts}
          scores={judged?.scores}
          review={
            over
              ? {
                  current: ply - 1,
                  aside: line !== undefined,
                  onSelect: (index) => setPlace({ step: index + 1 }),
                }
              : undefined
          }
        />
        {over && (
          <div className="toolbar">
            <StepButtons
              step={line?.at ?? step}
              last={line?.moves.length ?? last}
              onStep={(target) => setPlace(stepTo(place, target))}
            />
            {analysisHost && <AnalyseButton on={analyseOn} onToggle={toggleAnalysis} />}
            <span className="toolbar-gap" />
            <CopyTools fen={fen} pgn={pgn} />
          </div>
        )}
        {judged?.tally && <VerdictTally tally={judged.tally} />}
        {over && ready && !formOpen && (
          <div className="actions">
            <button
              type="button"
              className="primary"
              data-testid="show-new-game"
              onClick={() => setFormOpen(true)}
            >
              New game
            </button>
          </div>
        )}
        {playing && resignAsked && (
          <ResignPrompt
            disabled={link !== 'connected'}
            onKeepPlaying={() => setResignAsked(false)}
            onResign={() => {
              setResignAsked(false);
              send({ type: 'resign' });
            }}
          />
        )}
        {playing && !resignAsked && (
          <div className="actions">
            <ResignButton
              disabled={link !== 'connected' || !canResign(game)}
              onClick={() => setResignAsked(true)}
            />
            <UndoButton
              disabled={link !== 'connected' || undoSent || !canTakeBack(game)}
              onClick={() => {
                setUndoSent(true);
                send({ type: 'takeback' });
              }}
            />
            <HintButton
              left={game.hintsLeft}
              disabled={link !== 'connected' || hintSent || undoSent || !canHint(game)}
              onClick={() => {
                setHintSent(true);
                send({ type: 'hint' });
              }}
            />
            {ready && formHidden && (
              <button type="button" data-testid="show-new-game" onClick={() => setFormOpen(true)}>
                New game
              </button>
            )}
          </div>
        )}
        {ready && (
          <NewGameForm
            settings={settings}
            hidden={formHidden}
            onCancel={game ? () => setFormOpen(false) : undefined}
            submitRef={newGameButton}
          />
        )}
        <details
          className="more"
          data-testid="more"
          open={moreOpen}
          onToggle={(event) => setMoreOpen(event.currentTarget.open)}
        >
          <summary>More</summary>
          <div className="more-fields">
            {settingsShown && <FeedbackField settings={settings} />}
            <label className="check-field">
              <input
                type="checkbox"
                checked={searchLine}
                onChange={(event) => setSearchLine(event.target.checked)}
              />
              Show engine search line
            </label>
            {settingsShown && <LimitAndStartFields settings={settings} />}
          </div>
          {/* Kept through a new game, so an open panel stays open; the server resets its lines. */}
          {(game || transcript.length > 0) && <Transcript lines={transcript} />}
          {!over && (
            <div className="toolbar">
              <CopyTools fen={fen} pgn={pgn} />
            </div>
          )}
        </details>
      </aside>
    </main>
  );
}
