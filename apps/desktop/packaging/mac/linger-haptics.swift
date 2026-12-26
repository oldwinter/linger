// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, commit b2511c5411ecae7a0f8262b4f86868805a6c8c7c)
//
// macOS official AppKit NSHapticFeedbackManager helper for LingerX Desktop.
// Uses strictly public AppKit APIs (zero private frameworks, zero TCC prompts,
// no window, no Dock icon). Reads validated pulse sequences line-by-line from
// stdin and exits cleanly on EOF.

import AppKit
import Darwin
import Foundation

private enum HapticStep {
  case pulse(NSHapticFeedbackManager.FeedbackPattern)
  case delayMs(Int)
}

private let maxLineBytes = 48
private let inputChunkBytes = 1024
private let maxPulses = 3
private let maxStepDelayMs = 500
private let maxTotalDelayMs = 600

private func parsePattern(_ token: Substring) -> NSHapticFeedbackManager.FeedbackPattern? {
  switch token {
  case "alignment":
    return .alignment
  case "level":
    return .levelChange
  case "generic":
    return .generic
  default:
    return nil
  }
}

private func parseDelayMs(_ token: Substring) -> Int? {
  guard !token.isEmpty, token.count <= 3 else {
    return nil
  }
  if token.count > 1 && token.first == "0" {
    return nil
  }
  var value = 0
  for byte in token.utf8 {
    guard byte >= 0x30 && byte <= 0x39 else {
      return nil
    }
    value = value * 10 + Int(byte - 0x30)
  }
  guard value >= 0 && value <= maxStepDelayMs else {
    return nil
  }
  return value
}

private func parseSequence(_ rawLine: String) -> [HapticStep]? {
  let line = rawLine.hasSuffix("\r") ? String(rawLine.dropLast()) : rawLine
  guard !line.isEmpty, line.utf8.count <= maxLineBytes else {
    return nil
  }
  for byte in line.utf8 {
    let isLower = byte >= 0x61 && byte <= 0x7a
    let isDigit = byte >= 0x30 && byte <= 0x39
    let isComma = byte == 0x2c
    guard isLower || isDigit || isComma else {
      return nil
    }
  }

  let tokens = line.split(separator: ",", omittingEmptySubsequences: false)
  guard !tokens.isEmpty else {
    return nil
  }

  var steps: [HapticStep] = []
  steps.reserveCapacity(tokens.count)
  var pulseCount = 0
  var totalDelayMs = 0
  var expectPulseOnly = true

  for token in tokens {
    if let pattern = parsePattern(token) {
      pulseCount += 1
      guard pulseCount <= maxPulses else {
        return nil
      }
      steps.append(.pulse(pattern))
      expectPulseOnly = false
    } else if !expectPulseOnly, let delay = parseDelayMs(token) {
      totalDelayMs += delay
      guard totalDelayMs <= maxTotalDelayMs else {
        return nil
      }
      steps.append(.delayMs(delay))
      expectPulseOnly = true
    } else {
      return nil
    }
  }

  guard pulseCount >= 1, !expectPulseOnly else {
    return nil
  }
  return steps
}

@MainActor
private func performSequence(_ steps: [HapticStep]) {
  let performer = NSHapticFeedbackManager.defaultPerformer
  for step in steps {
    switch step {
    case .pulse(let pattern):
      performer.perform(pattern, performanceTime: .now)
    case .delayMs(let ms):
      if ms > 0 {
        Thread.sleep(forTimeInterval: TimeInterval(ms) / 1000.0)
      }
    }
  }
}

@MainActor
private func runLoop() {
  var lineBytes: [UInt8] = []
  lineBytes.reserveCapacity(maxLineBytes)
  var oversizedLine = false

  func processCurrentLine() {
    guard !oversizedLine, !lineBytes.isEmpty else {
      return
    }
    guard let line = String(bytes: lineBytes, encoding: .utf8),
      let steps = parseSequence(line)
    else {
      return
    }
    performSequence(steps)
  }

  // A persistent pipe may stay open for a minute between short commands.
  // Process available bytes without waiting for a full buffer or EOF.
  var chunk = [UInt8](repeating: 0, count: inputChunkBytes)
  while true {
    let count = Darwin.read(STDIN_FILENO, &chunk, inputChunkBytes)
    if count < 0 {
      if errno == EINTR { continue }
      exit(1)
    }
    if count == 0 {
      processCurrentLine()
      break
    }

    for byte in chunk.prefix(count) {
      if byte == 0x0A {
        processCurrentLine()
        lineBytes.removeAll(keepingCapacity: true)
        oversizedLine = false
      } else if !oversizedLine {
        if lineBytes.count < maxLineBytes {
          lineBytes.append(byte)
        } else {
          oversizedLine = true
        }
      }
    }
  }
  exit(0)
}

MainActor.assumeIsolated {
  runLoop()
}
