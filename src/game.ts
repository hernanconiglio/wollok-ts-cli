import chalk from 'chalk'
import cors from 'cors'
import express from 'express'
import http from 'http'
import logger from 'loglevel'
import { join } from 'path'
import { Server } from 'socket.io'
import { GAME_MODULE, Interpreter, RuntimeObject, WollokException } from 'wollok-ts'
import { Asset, boardState, buildDoubleClickedEvent, buildKeyPressEvent, buildKeyReleaseEvent, buildMouseClickedEvent, buildMouseEvent, buildMouseLookEvent, isMouseEvent, mouseImage, MouseEventName, Position, queueEvent, SoundState, soundState, updateMousePosition, VisualState, visualState } from 'wollok-web-tools/dist/game/utils.js'
import { DummyProfiler, EventProfiler, TimeMeasurer } from './time-measurer.js'
import { boardIcon, DynamicDiagramClient, ENTER, failureDescription, folderIcon, gameIcon, getSoundsFolder, imageIcon, isValidImage, isValidSound, keyboardIcon, loopIcon, mouseIcon, publicPath, soundIcon, successDescription, valueDescription } from './utils.js'

const { bold } = chalk

export const initializeGameClient = (project: string, assets: string, host: string, port: string): Server => {
  const app = express()
  const server = http.createServer(app)
  const io = new Server(server)
  const assetsPath = assets ? join(project, assets) : project

  app.use(
    cors({ allowedHeaders: '*' }),
    express.static(publicPath('game'), { maxAge: '1d' }),
    express.static(assetsPath, { maxAge: '1d' }))

  logger.info(`${folderIcon} Serving assets from ${valueDescription(assetsPath)}`)

  // Is this valid?
  const soundsFolder = getSoundsFolder(project, assets)
  if (soundsFolder !== assets) {
    app.use(cors({ allowedHeaders: '*' }), express.static(soundsFolder, { maxAge: '1d' }))
    logger.info(`${folderIcon} Serving sounds from: ${valueDescription(assetsPath)}`)
  }

  server.listen(parseInt(port), host)
  logger.info(`${ENTER}${gameIcon} Game available at ${bold(`http://${host}:${port}`)}`)

  return io
}

export const eventsFor = (io: Server, interpreter: Interpreter, dynamicDiagramClient: DynamicDiagramClient, assetFiles: Asset[]): void => {
  // The interpreter (and its onTick counters) survives browser reloads, so the game time must not
  // restart from 0 on every connection: otherwise every onTick freezes until the new clock catches up.
  let gameTimeBeforeConnection = 0

  io.on('connection', socket => {
    logger.info(successDescription('New connection!'))

    socket.on('keyPressed', (events: string[]) => {
      logger.debug(`${keyboardIcon} Key pressed: ${JSON.stringify(events, null, 2)}`)
      queueEvent(interpreter as any, ...events.map(code => buildKeyPressEvent(interpreter as any, code)))
    })

    socket.on('keyReleased', (events: string[]) => {
      logger.debug(`${keyboardIcon} Key realeased: ${JSON.stringify(events, null, 2)}`)
      queueEvent(interpreter as any, ...events.map(code => buildKeyReleaseEvent(interpreter as any, code)))
    })

    socket.on('mouseClicked', (position: Position) => {
      logger.debug(`${mouseIcon} Click: ${JSON.stringify(position, null, 2)}`)
      updateMousePosition(interpreter as any, position)
      queueEvent(interpreter as any, buildMouseClickedEvent(interpreter as any, position))
    })

    // First-person (3D) view: horizontal mouse movement while the pointer is captured
    socket.on('mouselook', (dx: number) => {
      if (typeof dx !== 'number' || !Number.isFinite(dx)) return // ignore anything the client should not send
      logger.debug(`${mouseIcon} Mouse look: ${dx}`)
      queueEvent(interpreter as any, buildMouseLookEvent(interpreter as any, dx))
    })

    socket.on('doubleClicked', (position: Position) => {
      logger.debug(`${mouseIcon} Double click: ${JSON.stringify(position, null, 2)}`)
      updateMousePosition(interpreter as any, position)
      queueEvent(interpreter as any, buildDoubleClickedEvent(interpreter as any, position))
    })

    socket.on('mouseEvent', ({ event, position }: { event: MouseEventName, position: Position }) => {
      if (!isMouseEvent(event)) return // ignore anything the client should not send
      logger.debug(`${mouseIcon} ${event}: ${JSON.stringify(position)}`)
      updateMousePosition(interpreter as any, position)
      queueEvent(interpreter as any, buildMouseEvent(interpreter as any, event, position))
    })

    const gameSingleton = interpreter.object(GAME_MODULE)
    // wait for client to be ready
    socket.on('ready', () => {
      logger.debug(successDescription('Client ready!'))

      // send static data
      const board = boardState(gameSingleton as any)
      logger.debug(`${boardIcon} Sending board: ${JSON.stringify(board, null, 2)}`)
      socket.emit('board', board)

      const images = assetFiles.filter(isValidImage)
      socket.emit('images', images)
      logger.debug(`${imageIcon} Sending images: ${JSON.stringify(images, null, 2)}`)

      const sounds = assetFiles.filter(isValidSound)
      socket.emit('music', sounds)
      logger.debug(`${soundIcon} Sending sounds: ${JSON.stringify(sounds, null, 2)}`)

      // then start the game
      socket.emit('start')
    })

    const flushInterval = 17
    const profiler = logger.getLevel() >= logger.levels.DEBUG
      ? new EventProfiler(logger, `${loopIcon} GAME-LOOP`)
      : new DummyProfiler()

    const start = new TimeMeasurer()
    const gameTime = () => gameTimeBeforeConnection + start.elapsedTime()
    const id = setInterval(() => {
      try {
        profiler.start()
        interpreter.send('flushEvents', gameSingleton, interpreter.reify(gameTime()))
        draw(interpreter, io)
        profiler.stop()

        dynamicDiagramClient.onReload(interpreter)
        if (!gameSingleton.get('running')?.innerBoolean) {
          clearInterval(id)
          process.exit(0)
        }
      } catch (error: any) {
        interpreter.send('stop', gameSingleton)
        socket.emit('errorDetected', error.message)
        clearInterval(id)
      }
    }, flushInterval)

    socket.on('disconnect', () => {
      clearInterval(id)
      gameTimeBeforeConnection = gameTime()
      logger.info(successDescription('Game closed'))
    })

  })
}

export const getVisuals = (game: RuntimeObject, interpreter: Interpreter): VisualState[] =>
  (game.get('visuals')?.innerCollection ?? []).map(visual => visualState(interpreter as any, visual as any))

export const getSounds = (game: RuntimeObject): SoundState[] =>
  (game.get('sounds')?.innerCollection ?? [] as any).map(soundState)

const draw = (interpreter: Interpreter, io: Server) => {
  const game = interpreter?.object(GAME_MODULE)
  try {
    const board = boardState(game as any)
    io.emit('board', board)
    const visuals = getVisuals(game, interpreter)
    io.emit('visuals', visuals)
    const sounds = getSounds(game)
    io.emit('sounds', sounds)
    io.emit('mouseImage', mouseImage(interpreter as any) ?? null)
  } catch (error: any) {
    logger.error(failureDescription(error instanceof WollokException ? error.message : 'Exception while executing the program'))
    const debug = logger.getLevel() <= logger.levels.DEBUG
    if (debug) logger.error(error)
    interpreter.send('stop', game)
  }
}