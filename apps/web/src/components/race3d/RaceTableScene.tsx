import { Canvas, useFrame, useThree } from "@react-three/fiber";
import { CuboidCollider, Physics, RigidBody, type RapierRigidBody } from "@react-three/rapier";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { CanvasTexture, DoubleSide, ExtrudeGeometry, Group, PCFSoftShadowMap, RepeatWrapping, Shape, SRGBColorSpace, TextureLoader, Vector3 } from "three";
import { RaceActionIsland } from "../RaceActionIsland";
import { FinishFireworks } from "./FinishFireworks";
import type { ActionMoment } from "../../eventPresentation";
import type { PlayerState, PropThrow } from "../../protocol";
import { TauntEffects } from "./TauntEffects";
import { useTranslation } from "react-i18next";

import { athleteText } from "../../i18n/athletes";
import { assetUrl } from "../../runtimeConfig";
import { actionId } from "../../gameClient";
import {
  assignRacerPlacements,
  BOARD_SIZE,
  RACER_PIECE_DIMENSIONS,
  racerPieceScale,
  trackPose,
} from "./trackLayout";
import { createBoardCanvas, drawBoardArtwork, loadBoardAtlas } from "./boardArtwork";
import { TableDice, type DiceLauncher, type DiceThrowState } from "./TableDice";
import { boardTextureScale, racePixelRatio } from "./renderQuality";
import { festivalArtEnabled } from "../../artPack";

export interface RaceTableSceneProps {
  decision?: ReactNode;
  taunts?: PropThrow[];
  onPropImpact?: (event: PropThrow) => void;
  turnKey?: string;
  moment?: ActionMoment | null;
  players: PlayerState[];
  finishLine: number;
  trackName: "Standard" | "WildWilds";
  focus?: { athleteId: string; playerId?: string; close: boolean } | null;
  activePlayerId?: string | null;
  dice: {
    enabled: boolean;
    playbackBusy?: boolean;
    targetValue: number | null;
    restingValue: number;
    rollKey: string;
    autoThrow: boolean;
    resetKey: number;
    activePlayerName: string;
    onThrow: (throwId: string) => void;
    onSettled: () => void;
  };
}

const PLAYER_COLORS = ["#e8422e", "#4386c6", "#efbd25", "#43a45c", "#d45f9d", "#855ab0"];
function createWoodTexture(maxAnisotropy: number, repeatX = 1, repeatY = 1): CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = 1024;
  canvas.height = 512;
  const context = canvas.getContext("2d");
  if (context) {
    const base = context.createLinearGradient(0, 0, 0, canvas.height);
    base.addColorStop(0, "#9a7652");
    base.addColorStop(0.48, "#7d5a3d");
    base.addColorStop(1, "#68482f");
    context.fillStyle = base;
    context.fillRect(0, 0, canvas.width, canvas.height);

    // Long, restrained walnut grain: deterministic so the board does not shimmer.
    for (let i = 0; i < 104; i += 1) {
      const y = (i * 73) % canvas.height;
      const phase = i * 1.31;
      context.beginPath();
      for (let x = 0; x <= canvas.width; x += 16) {
        const wave = Math.sin(x * 0.008 + phase) * (1.1 + (i % 5) * 0.35)
          + Math.sin(x * 0.025 + phase * 0.7) * 0.55;
        if (x === 0) context.moveTo(x, y + wave);
        else context.lineTo(x, y + wave);
      }
      context.strokeStyle = i % 4 === 0 ? "#d8b58a24" : "#34231825";
      context.lineWidth = i % 7 === 0 ? 2 : 1;
      context.stroke();
    }

    // Board seams and subtle end-grain joints.
    for (const y of [170, 341]) {
      context.strokeStyle = "#39271965";
      context.lineWidth = 3;
      context.beginPath(); context.moveTo(0, y); context.lineTo(canvas.width, y); context.stroke();
      context.strokeStyle = "#e0bd9450";
      context.lineWidth = 1;
      context.beginPath(); context.moveTo(0, y + 3); context.lineTo(canvas.width, y + 3); context.stroke();
    }
    for (const [x, y] of [[318, 86], [746, 260], [465, 430]] as const) {
      context.save();
      context.translate(x, y);
      context.rotate(-0.08);
      context.strokeStyle = "#38271955";
      context.lineWidth = 2;
      context.beginPath(); context.ellipse(0, 0, 23, 7, 0, 0, Math.PI * 2); context.stroke();
      context.strokeStyle = "#d8b58a35";
      context.lineWidth = 1;
      context.beginPath(); context.ellipse(0, 0, 13, 3, 0, 0, Math.PI * 2); context.stroke();
      context.restore();
    }
  }
  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  texture.wrapS = RepeatWrapping;
  texture.wrapT = RepeatWrapping;
  texture.repeat.set(repeatX, repeatY);
  texture.anisotropy = Math.min(8, Math.max(1, maxAnisotropy));
  return texture;
}

/** Fixed heading, elevated tabletop perspective; only framing moves. */
function RaceCamera({ players, finishLine, focus, activePlayerId, overview, locked, reducedMotion }:
  Pick<RaceTableSceneProps, "players" | "finishLine" | "focus" | "activePlayerId"> &
  { overview: boolean; locked: boolean; reducedMotion: boolean }) {
  const { camera, size } = useThree();
  const target = useRef(new Vector3());
  const nextTarget = useRef(new Vector3());
  const nextPosition = useRef(new Vector3());
  const initialized = useRef(false);
  const focused = focus ? players
    .filter(player => !focus.playerId || player.id === focus.playerId)
    .flatMap(player => player.activeRacers)
    .find(racer => racer.id === focus.athleteId) : undefined;
  const active = players.find(player => player.id === activePlayerId);
  const racer = focused ?? active?.activeRacers.find(item => !item.finished && !item.eliminated);
  const wide = overview || !racer;
  const point = racer ? trackPose(racer.position, finishLine).position : { x: 0, z: 0 };
  const aspect = Math.max(0.35, size.width / Math.max(1, size.height));
  const halfFov = Math.tan(19 * Math.PI / 180);
  // Fit the entire board for overview; follow keeps both lanes in view.
  const distance = wide
    ? Math.max(21, 14 / (halfFov * aspect) + 4.2, 5.7 / halfFov + 4.2)
    : Math.max(12.5, 4.8 / (halfFov * aspect), 4.2 / halfFov);

  useFrame((_, delta) => {
    if (locked && initialized.current) return;
    nextTarget.current.set(wide ? 0 : Math.max(-9, Math.min(9, point.x)), 0.25,
      wide ? 0 : Math.max(-0.9, Math.min(0.9, point.z * 0.35)));
    // Elevation ~58°, modest yaw keeps the printed spaces readable.
    nextPosition.current.set(0.065, 0.85, 0.52).normalize().multiplyScalar(distance).add(nextTarget.current);
    const blend = !initialized.current || reducedMotion ? 1 : 1 - Math.exp(-delta * 9);
    target.current.lerp(nextTarget.current, blend);
    camera.position.lerp(nextPosition.current, blend);
    if (camera.position.distanceToSquared(nextPosition.current) < 0.000025) camera.position.copy(nextPosition.current);
    if (target.current.distanceToSquared(nextTarget.current) < 0.000025) target.current.copy(nextTarget.current);
    camera.lookAt(target.current);
    camera.updateMatrixWorld();
    initialized.current = true;
  }, -2);
  return null;
}

function BoardArtwork({ trackName }: Pick<RaceTableSceneProps, "trackName">) {
  const { gl } = useThree();
  const texture = useMemo(() => {
    const next = new CanvasTexture(createBoardCanvas(trackName, festivalArtEnabled ? boardTextureScale(gl.capabilities.maxTextureSize) : 2));
    next.colorSpace = SRGBColorSpace;
    next.anisotropy = Math.min(festivalArtEnabled ? 16 : 8, gl.capabilities.getMaxAnisotropy());
    return next;
  }, [gl, trackName]);
  useEffect(() => {
    let active = true;
    loadBoardAtlas().then((image) => {
      if (!active) return;
      const context = (texture.image as HTMLCanvasElement).getContext("2d");
      if (context) {
        drawBoardArtwork(context, trackName, image);
        texture.needsUpdate = true;
      }
    }).catch(() => { /* The drawn course remains usable if the print cannot load. */ });
    return () => { active = false; texture.dispose(); };
  }, [texture, trackName]);
  return <mesh receiveShadow position={[0, 0.258, 0]} rotation={[-Math.PI / 2, 0, 0]} renderOrder={1}>
    <planeGeometry args={[BOARD_SIZE.width, BOARD_SIZE.depth]} />
    {festivalArtEnabled
      ? <meshPhysicalMaterial map={texture} transparent roughness={.78} metalness={0}
        clearcoat={.12} clearcoatRoughness={.85} polygonOffset polygonOffsetFactor={-1} />
      : <meshStandardMaterial map={texture} transparent roughness={.95} metalness={0}
        polygonOffset polygonOffsetFactor={-1} />}
  </mesh>;
}

function BoardBase() {
  const { gl } = useThree();
  const edgeTexture = useMemo(
    () => createWoodTexture(gl.capabilities.getMaxAnisotropy(), 0.85, 0.8),
    [gl],
  );
  useEffect(() => () => edgeTexture.dispose(), [edgeTexture]);
  const geometry = useMemo(() => {
    const x = BOARD_SIZE.width / 2;
    const z = BOARD_SIZE.depth / 2;
    const radius = 0.94;
    const shape = new Shape();
    shape.moveTo(-x + radius, -z);
    shape.lineTo(x - radius, -z);
    shape.quadraticCurveTo(x, -z, x, -z + radius);
    shape.lineTo(x, z - radius);
    shape.quadraticCurveTo(x, z, x - radius, z);
    shape.lineTo(-x + radius, z);
    shape.quadraticCurveTo(-x, z, -x, z - radius);
    shape.lineTo(-x, -z + radius);
    shape.quadraticCurveTo(-x, -z, -x + radius, -z);
    return new ExtrudeGeometry(shape, {
      depth: 0.3,
      bevelEnabled: true,
      bevelSize: 0.055,
      bevelThickness: 0.035,
      bevelSegments: 5,
      steps: 1,
      curveSegments: 32,
    });
  }, []);
  useEffect(() => () => geometry.dispose(), [geometry]);
  return <mesh geometry={geometry} castShadow receiveShadow position={[0, -0.085, 0]} rotation={[-Math.PI / 2, 0, 0]}>
    <meshStandardMaterial attach="material-0" color="#30251d" roughness={0.88} />
    <meshStandardMaterial attach="material-1" map={edgeTexture} color="#c49a70" roughness={0.74} metalness={0.025} />
  </mesh>;
}

function TrackBoard({ trackName }: Pick<RaceTableSceneProps, "trackName">) {
  return <RigidBody type="fixed" colliders={false} friction={0.9} restitution={0.25}>
    <BoardBase />
    <CuboidCollider args={[BOARD_SIZE.width / 2, 0.17, BOARD_SIZE.depth / 2]} position={[0, 0.08, 0]} />
    <BoardArtwork trackName={trackName} />
  </RigidBody>;
}

function RacerPiece({ athleteId, name, color, world, slotCount, tripped, finished, finishPosition, eliminated, reducedMotion, highlight }: {
  highlight?: string;
  athleteId: string; name: string; color: string; world: { x: number; z: number };
  reducedMotion: boolean; slotCount: number; tripped: boolean; finished: boolean; finishPosition?: number | null; eliminated: boolean;
}) {
  const { gl } = useThree();
  const texture = useMemo(() => {
    const next = new TextureLoader().load(assetUrl("assets/racer-tokens/" + athleteId + ".webp"));
    next.colorSpace = SRGBColorSpace;
    next.anisotropy = Math.min(8, gl.capabilities.getMaxAnisotropy());
    return next;
  }, [athleteId, gl]);
  useEffect(() => () => texture.dispose(), [texture]);
  const body = useRef<RapierRigidBody>(null);
  const poseGroup = useRef<Group>(null);
  const initialPosition = useRef<[number, number, number]>([world.x, 0.285, world.z]);
  useFrame((state, delta) => {
    if (body.current) {
      const current = body.current.translation();
      const blend = reducedMotion ? 1 : 1 - Math.exp(-delta * 14);
      body.current.setNextKinematicTranslation({
        x: current.x + (world.x - current.x) * blend,
        y: 0.285,
        z: current.z + (world.z - current.z) * blend,
      });
    }

    // Trip and recovery are animated from the authoritative snapshot state.
    // The rigid body stays stable while the visual standee eases down/up.
    if (poseGroup.current) {
      const blend = reducedMotion ? 1 : 1 - Math.exp(-delta * 9);
      const targetLean = tripped ? -Math.PI / 2 : 0;
      poseGroup.current.rotation.x += (targetLean - poseGroup.current.rotation.x) * blend;
      const idle = tripped ? 0 : Math.sin(state.clock.elapsedTime * 2.2 + athleteId.length) * 0.009;
      const sway = tripped ? 0 : Math.sin(state.clock.elapsedTime * 1.7 + athleteId.length) * 0.014;
      poseGroup.current.position.y += (idle - poseGroup.current.position.y) * blend;
      poseGroup.current.rotation.z += (sway - poseGroup.current.rotation.z) * blend;
    }
  });
  const scale = racerPieceScale(slotCount);
  const baseHeight = 0.18 * scale;
  const baseRadius = RACER_PIECE_DIMENSIONS.baseRadius * scale;
  const portraitWidth = RACER_PIECE_DIMENSIONS.portraitWidth * scale;
  const portraitHeight = RACER_PIECE_DIMENSIONS.portraitHeight * scale;
  const portraitCenter = baseHeight + portraitHeight / 2 - 0.035 * scale;
  return <RigidBody type="kinematicPosition" ref={body} colliders={false} position={initialPosition.current}>
    <CuboidCollider args={[portraitWidth / 2, (baseHeight + portraitHeight) / 2, 0.075 * scale]}
      position={[0, (baseHeight + portraitHeight) / 2, 0]} friction={0.7} restitution={0.45} />
    {highlight && <mesh position={[0, 0.025, 0]} rotation={[-Math.PI / 2, 0, 0]}>
      <ringGeometry args={[baseRadius * 1.2, baseRadius * 1.6, 48]} />
      <meshBasicMaterial color={highlight} side={DoubleSide} depthTest={false} />
    </mesh>}
    <mesh castShadow receiveShadow position={[0, baseHeight / 2, 0]}>
      <cylinderGeometry args={[baseRadius * 0.9, baseRadius, baseHeight, 32]} />
      <meshStandardMaterial color={eliminated ? "#777777" : color} roughness={0.58} metalness={0.06} />
    </mesh>
    <mesh position={[0, baseHeight * 0.87, 0]} rotation={[-Math.PI / 2, 0, 0]}>
      <torusGeometry args={[baseRadius * 0.76, 0.009 * scale, 8, 32]} />
      <meshStandardMaterial color="#d2a65d" metalness={0.72} roughness={0.34} />
    </mesh>
    {/* Pivot at the top of the base: the wooden foot stays planted when tripped. */}
    <group ref={poseGroup} position={[0, baseHeight, 0]}>
      {/* A dark hardwood core gives the printed character a real standee edge. */}
      <mesh castShadow receiveShadow position={[0, portraitHeight / 2 - 0.035 * scale, 0]}>
        <boxGeometry args={[portraitWidth, portraitHeight, 0.07 * scale]} />
        <meshStandardMaterial color="#3c281b" roughness={0.78} />
      </mesh>
      <mesh castShadow position={[0, portraitHeight / 2 - 0.035 * scale, 0.036 * scale]}>
        <planeGeometry args={[portraitWidth, portraitHeight]} />
        <meshStandardMaterial map={texture} transparent alphaTest={0.08} roughness={0.72} opacity={eliminated ? 0.55 : 1} />
      </mesh>
      <mesh castShadow position={[0, portraitHeight / 2 - 0.035 * scale, -0.036 * scale]} rotation={[0, Math.PI, 0]}>
        <planeGeometry args={[portraitWidth, portraitHeight]} />
        <meshStandardMaterial map={texture} transparent alphaTest={0.08} roughness={0.72} opacity={eliminated ? 0.55 : 1} />
      </mesh>
    </group>
    {finished && <mesh position={[0, baseHeight + 0.01, baseRadius * 1.1]} rotation={[-Math.PI / 2, 0, 0]}>
      <ringGeometry args={[baseRadius * 0.52, baseRadius * 0.72, 24]} /><meshBasicMaterial color="#efbd25" />
    </mesh>}
    {finished && (finishPosition === 1 || finishPosition === 2) && <FinishFireworks place={finishPosition} reducedMotion={reducedMotion} />}
    <mesh visible={false} name={name} />
  </RigidBody>;
}

function RacerFleet({ players, finishLine, reducedMotion, moment, focus }: Pick<RaceTableSceneProps, "players" | "finishLine" | "moment" | "focus"> & { reducedMotion: boolean }) {
  const racers = players.flatMap((player, playerIndex) => player.activeRacers.map((racer) => ({
    athleteId: racer.id,
    playerIndex,
    position: racer.position,
    finished: racer.finished,
    finishPosition: racer.finishPosition,
    eliminated: racer.eliminated,
  })));
  const { t } = useTranslation();
  const placements = assignRacerPlacements(racers, finishLine);
  return <>{placements.map((placement) => {
    const player = players[placement.playerIndex];
    const racer = player.activeRacers.find((item) => item.id === placement.athleteId)!;
    return <RacerPiece key={`${player.id}:${racer.id}`} athleteId={racer.id} name={athleteText(t, racer).name}
      highlight={moment?.target.playerId === player.id && moment.target.athleteId === racer.id ? "#ff9247"
        : moment?.source.playerId === player.id && moment.source.athleteId === racer.id ? "#37d7ec"
        : focus?.athleteId === racer.id && (!focus.playerId || focus.playerId === player.id) ? "#37d7ec" : undefined}
      reducedMotion={reducedMotion} color={PLAYER_COLORS[placement.playerIndex]} world={placement.world} slotCount={placement.slotCount} tripped={racer.tripped}
      finished={racer.finished} finishPosition={racer.finishPosition} eliminated={racer.eliminated} />;
  })}</>;
}

function TableAndBounds() {
  const { gl } = useThree();
  const texture = useMemo(() => {
    if (festivalArtEnabled) {
      const next = new TextureLoader().load(assetUrl("assets/art-pack/festival-background.webp"));
      next.colorSpace = SRGBColorSpace;
      next.anisotropy = Math.min(8, gl.capabilities.getMaxAnisotropy());
      return next;
    }
    return createWoodTexture(gl.capabilities.getMaxAnisotropy(), 1.6, 1);
  }, [gl]);
  useEffect(() => () => texture.dispose(), [texture]);
  return <RigidBody type="fixed" colliders={false}>
    <mesh receiveShadow position={[0, -0.12, 0]}>
      <boxGeometry args={[27, 0.2, 10]} />
      <meshStandardMaterial map={texture} color={festivalArtEnabled ? "#f1ead7" : "#ffffff"} roughness={festivalArtEnabled ? 1 : 0.76} metalness={festivalArtEnabled ? 0 : 0.025} />
    </mesh>
    <CuboidCollider args={[13.5, 0.1, 5]} position={[0, -0.12, 0]} />
    <CuboidCollider args={[13.5, 0.8, 0.1]} position={[0, 0.4, -5]} />
    <CuboidCollider args={[13.5, 0.8, 0.1]} position={[0, 0.4, 5]} />
    <CuboidCollider args={[0.1, 0.8, 5]} position={[-13.5, 0.4, 0]} />
    <CuboidCollider args={[0.1, 0.8, 5]} position={[13.5, 0.4, 0]} />
  </RigidBody>;
}

function Scene({ turnKey, moment, taunts = [], onPropImpact, players, finishLine, trackName, dice, focus, reducedMotion, onDiceStateChange, registerDiceLauncher }: RaceTableSceneProps & {
  reducedMotion: boolean;
  onDiceStateChange: (state: DiceThrowState) => void;
  registerDiceLauncher: (launcher: DiceLauncher | null) => void;
}) {
  return <>
    {!festivalArtEnabled && <color attach="background" args={["#2b2118"]} />}
    <hemisphereLight intensity={0.82} color="#fff1dc" groundColor="#38281d" />
    <directionalLight castShadow position={[-8, 16, 11]} intensity={2.05} color="#fff0d7"
      shadow-mapSize={[2048, 2048]} shadow-bias={-0.00015} shadow-normalBias={0.025} shadow-radius={4}
      shadow-camera-near={4} shadow-camera-far={34}
      shadow-camera-left={-14} shadow-camera-right={14} shadow-camera-top={7} shadow-camera-bottom={-7} />
    <TauntEffects events={taunts} players={players} finishLine={finishLine} reducedMotion={reducedMotion} onImpact={onPropImpact} />
    <Physics gravity={[0, -12, 0]}>
      <TableAndBounds />
      <TrackBoard trackName={trackName} />
      <Suspense fallback={null}><RacerFleet focus={focus} moment={moment} players={players} finishLine={finishLine} reducedMotion={reducedMotion} /></Suspense>
      <TableDice turnKey={turnKey} {...dice} reducedMotion={reducedMotion} onStateChange={onDiceStateChange} registerLauncher={registerDiceLauncher} />
    </Physics>
  </>;
}

function HtmlFallback({ players, finishLine, dice, moment, decision }: RaceTableSceneProps) {
  const { t } = useTranslation();
  return <section className="race-table-fallback" aria-label={t("race3d.position")}>
    <div className="fallback-racers">
      {players.flatMap((player) => player.activeRacers.map((racer) => <div key={`${player.id}:${racer.id}`}>
        <strong>{athleteText(t, racer).name}</strong>
        <span>{racer.eliminated ? t("race3d.eliminated") : racer.finished ? t("race3d.finished") : `${racer.position} / ${finishLine}`}{racer.tripped ? t("race3d.trippedSuffix") : ""}</span>
      </div>))}
    </div>
    <div className={dice.targetValue ? "fallback-die landed" : "fallback-die"}>{dice.targetValue ?? dice.restingValue}</div>
    <RaceActionIsland decision={decision} moment={moment} busy={!!dice.playbackBusy} status={dice.playbackBusy ? t("race3d.playingAction") : dice.enabled ? t("race3d.dragToThrow") : t("race3d.waitingFor", { name: dice.activePlayerName })}>
      <button className="dice-throw-button" disabled={!dice.enabled} onClick={() => dice.onThrow(actionId())}>{t("race3d.roll")}</button>
    </RaceActionIsland>
  </section>;
}

export function RaceTableScene(props: RaceTableSceneProps) {
  const { t } = useTranslation();
  const [diceState, setDiceState] = useState<DiceThrowState>("ready");
  const [overview, setOverview] = useState(false);
  const cameraLocked = diceState === "dragging" || diceState === "rolling" || diceState === "settling";
  const diceLauncher = useRef<DiceLauncher | null>(null);
  const registerDiceLauncher = useCallback((launcher: DiceLauncher | null) => { diceLauncher.current = launcher; }, []);
  const [webglAvailable] = useState(() => {
    try {
      const canvas = document.createElement("canvas");
      return Boolean(canvas.getContext("webgl2") || canvas.getContext("webgl"));
    } catch { return false; }
  });
  const [reducedMotion] = useState(() => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false);
  if (!webglAvailable) return <HtmlFallback {...props} />;
  const status = diceState === "preparing" ? t("race3d.preparing")
    : diceState === "settled" && props.dice.targetValue ? t("race3d.rollingValue", { value: props.dice.targetValue })
      : diceState === "rolling" || diceState === "settling" ? t("race3d.playerRolling", { name: props.dice.activePlayerName })
        : props.dice.playbackBusy ? t("race3d.playingAction")
          : props.dice.enabled ? t("race3d.dragToThrow") : t("race3d.waitingFor", { name: props.dice.activePlayerName });
  return <section className={"race-table-3d" + (props.dice.enabled ? " dice-enabled" : "")} aria-label={t("race3d.table")}>
    <div className="race-table-viewport">
      <Canvas shadows dpr={festivalArtEnabled ? racePixelRatio(window.devicePixelRatio || 1) : [1, 1.75]}
        camera={{ position: [0, 24, 15], fov: 38, near: 0.1, far: 300 }}
        gl={{ antialias: true, alpha: festivalArtEnabled, powerPreference: "high-performance" }}
        onCreated={({ gl }) => { gl.shadowMap.type = PCFSoftShadowMap; }}>
        <RaceCamera players={props.players} finishLine={props.finishLine} focus={props.focus} activePlayerId={props.activePlayerId}
          overview={overview} locked={cameraLocked} reducedMotion={reducedMotion} />
        <Scene {...props} reducedMotion={reducedMotion} onDiceStateChange={setDiceState} registerDiceLauncher={registerDiceLauncher} />
      </Canvas>
    </div>
    <div className="camera-controls" role="group" aria-label={t("race3d.camera")}>
      <button type="button" aria-pressed={!overview} disabled={cameraLocked || diceState === "preparing"} onClick={() => setOverview(false)}>{t("race3d.follow")}</button>
      <button type="button" aria-pressed={overview} disabled={cameraLocked || diceState === "preparing"} onClick={() => setOverview(true)}>{t("race3d.overview")}</button>
    </div>
    <RaceActionIsland decision={props.decision} moment={props.moment} busy={diceState !== "ready" || !!props.dice.playbackBusy} status={status}>
      <button className="dice-throw-button" disabled={!props.dice.enabled || diceState !== "ready"} onClick={() => {
        const throwId = actionId();
        if (diceLauncher.current?.(throwId)) props.dice.onThrow(throwId);
      }}>{t("race3d.roll")}</button>
    </RaceActionIsland>
  </section>;
}
