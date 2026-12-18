'use strict'

const { Engine, FilterSet, FilterFormat, RuleTypes } = require('adblock-rs')

const braveDebugLib = require('../debug')
const braveS3Lib = require('../s3')
const braveValidationLib = require('../validation')

// Static lists that we use entirely in the default set of filters
const COIN_MINER_URL = 'https://raw.githubusercontent.com/brave/adblock-lists/master/coin-miners.txt'
const BRAVE_UNBREAK_URL_OLD = 'https://raw.githubusercontent.com/brave/adblock-lists/master/brave-unbreak.txt'
const BRAVE_UNBREAK_URL_NEW = 'https://raw.githubusercontent.com/brave/adblock-lists/master/brave-lists/brave-unbreak.txt'
const BRAVE_SPECIFIC_URL = 'https://raw.githubusercontent.com/brave/adblock-lists/master/brave-lists/brave-specific.txt'
const UBLOCK_UNBREAK_URL = 'https://raw.githubusercontent.com/uBlockOrigin/uAssets/master/filters/unbreak.txt'
const NOTIFICATIONS_URL = 'https://easylist-downloads.adblockplus.org/fanboy-notifications.txt'
const IOS_SPECIFIC_URL = 'https://raw.githubusercontent.com/brave/adblock-lists/master/brave-lists/brave-ios-specific.txt'
const STATIC_RULE_URLS = [COIN_MINER_URL, BRAVE_UNBREAK_URL_OLD, BRAVE_UNBREAK_URL_NEW, BRAVE_SPECIFIC_URL, UBLOCK_UNBREAK_URL, NOTIFICATIONS_URL, IOS_SPECIFIC_URL]

const REGIONAL_CATALOG_URL = 'https://raw.githubusercontent.com/brave/adblock-resources/master/filter_lists/list_catalog.json'

// Separate from STATIC_RULE_URLS as we want to extract out the Ad-shield section from this list
const UBLOCK_FILTERS_GENERAL = 'https://raw.githubusercontent.com/uBlockOrigin/uAssets/master/filters/filters-general.txt'
// Separate from STATIC_RULE_URLS as we want to extract out the ad-shield sections from this list
const EASYLIST_ADSERVERS = 'https://raw.githubusercontent.com/easylist/easylist/refs/heads/master/easylist/easylist_adservers.txt'

/**
 * @file
 * Lambda action for assembling adblock-rust DAT files and iOS content-blocking
 * files from the slim list.
 */

/**
 * Check whether the given invocation arguments for the lambda are valid,
 * and return a version of them that are valid, after doing things like
 * filling in optional arguments, etc.
 *
 * Optional arguments
 *  - slimListS3Bucket {string}
 *      The S3 bucket to read from. Defaults to `adblock-data`
 *  - slimListS3Key {string}
 *      The S3 key to read slim list from.  Defaults to `slim-list/latest.json`
 *  - destS3Bucket {string}
 *      The S3 bucket to write to. Defaults to `adblock-data`
 *
 * @return [bool, object|string]
 *   Returns either false, and then a string describing the error in the
 *   arguments, or true, and a frozen object with arguments prepared for
 *   operating on.
 */
const validateArgs = async inputArgs => {
  const isString = braveValidationLib.ofTypeAndTruthy.bind(undefined, 'string')
  const validationRules = {
    slimListS3Bucket: {
      validate: isString,
      default: 'adblock-data'
    },
    slimListS3Key: {
      validate: isString,
      default: 'slim-list/latest.json'
    },
    readAcl: {
      validate: isString,
      default: 'uri="http://acs.amazonaws.com/groups/global/AuthenticatedUsers"'
    },
    destS3Bucket: {
      validate: isString,
      default: 'adblock-data'
    }
  }

  const [isValid, msg] = braveValidationLib.applyValidationRules(
    inputArgs, validationRules)

  if (isValid === false) {
    return [false, msg]
  }

  return [true, Object.freeze(msg)]
}

/**
 * Lambda function to build content blocking rules and a corresponding DAT file
 * from an existing slim-list.
 */
const start = async args => {
  const rulesToAssemble = JSON.parse(await (await braveS3Lib.read(args.slimListS3Bucket, args.slimListS3Key)).transformToString('utf8'))

  if (rulesToAssemble.length === 0) {
    const errMsg = '0 rules were fetched from the slim list bucket. This should never happen.'
    throw Error(errMsg)
  }

  braveDebugLib.log(`Fetched ${rulesToAssemble.length} rules from the slim list bucket.`)

  braveDebugLib.log('About to fetch and add rules from static lists')
  // fetch `filtersGeneralList` separate as we want to extract out Ad-Shield section
  const [filtersGeneralList, easylistAdserversList, ...staticRuleLists] = await Promise.all([
    fetch(UBLOCK_FILTERS_GENERAL).then(r => r.text()),
    fetch(EASYLIST_ADSERVERS).then(r => r.text()),
    ...STATIC_RULE_URLS.map(url => fetch(url).then(r => r.text()))
  ])

  // filter out Ad-Shield section from filters-general, add to slim-list rules
  const lines = filtersGeneralList.split('\n')
  const startIndex = lines.findIndex(line => line.includes('! SECTION: Ad-Shield'))
  const endIndex = lines.findIndex(line => line.includes('! !SECTION: Ad-Shield'))
  if (startIndex !== -1 && endIndex !== -1 && (startIndex + 1) < endIndex) {
    const filteredGeneralRules = lines.slice(startIndex + 1, endIndex)
    braveDebugLib.log(`Found ${filteredGeneralRules.length} Ad-Shield lines in filters-general`)
    staticRuleLists.push(filteredGeneralRules.join('\n'))
  } else {
    const msg = 'Ad-Shield section not found in filters-general. We are unable to parse Ad-Shield rules for slim-list.'
    braveDebugLib.log(msg)
    throw Error(msg)
  }

  // filter out ad-shield section from easylist_adservers, add to slim-list rules
  // the section is bounded by two `! ad-shield` comment lines
  const adserversLines = easylistAdserversList.split('\n')
  const adserversStartIndex = adserversLines.findIndex(line => line.startsWith('! ad-shield'))
  const adserversEndIndex = adserversLines.findIndex((line, index) => index > adserversStartIndex && line.startsWith('! ad-shield'))
  if (adserversStartIndex !== -1 && adserversEndIndex !== -1 && (adserversStartIndex + 1) < adserversEndIndex) {
    const adserversRules = adserversLines.slice(adserversStartIndex + 1, adserversEndIndex)
    braveDebugLib.log(`Found ${adserversRules.length} ad-shield lines in easylist_adservers`)
    staticRuleLists.push(adserversRules.join('\n'))
  } else {
    const msg = 'ad-shield section not found in easylist_adservers. We are unable to parse ad-shield rules for slim-list.'
    braveDebugLib.log(msg)
    throw Error(msg)
  }

  for (const staticRuleList of staticRuleLists) {
    const staticRules = staticRuleList.split('\n')
    rulesToAssemble.push(...staticRules)
  }
  braveDebugLib.log(`Successfully added rules from static lists, got ${rulesToAssemble.length} rules in total`)

  braveDebugLib.log('About to convert default list to iOS content blocking syntax')
  const { contentBlockingRules, datBuffer, filtersUsed } = convertRules(rulesToAssemble, FilterFormat.STANDARD)
  braveDebugLib.log('Saving the set of default rules used')
  await braveS3Lib.write(args.destS3Bucket, 'ios/latest.txt', filtersUsed, args.readAcl, 'text/plain')

  braveDebugLib.log('Saving the new default content-blocking rules')
  await braveS3Lib.write(args.destS3Bucket, 'ios/latest.json', contentBlockingRules, args.readAcl, 'application/json')

  braveDebugLib.log('Saving the new default DAT')
  await braveS3Lib.write(args.destS3Bucket, 'ios/latest.dat', datBuffer, args.readAcl)

  const regionalCatalog = await fetch(REGIONAL_CATALOG_URL).then(r => r.json())
  for (const regionalEntry of regionalCatalog) {
    if (regionalEntry.default_enabled === true) {
      continue
    }
    let rules = []
    for (const source of regionalEntry.sources) {
      if (source.format !== FilterFormat.STANDARD) {
        throw new Error('slim-list currently does not support list formats other than STANDARD')
      }
      const thisListContent = (await fetch(source.url).then(r => r.text())).trim()
      if (thisListContent.length === 0) {
        console.error(`${source} returned an empty result. Skipping.`)
        continue
      }
      // https://github.com/nodejs/node/issues/16870#issuecomment-342738511
      rules = [...rules, ...thisListContent.split('\n')]
    }
    braveDebugLib.log(`About to convert ${regionalEntry.title} to iOS content blocking syntax`)
    const { contentBlockingRules, datBuffer, filtersUsed } = convertRules(rules, FilterFormat.STANDARD)
    braveDebugLib.log(`Saving the set of rules used from ${regionalEntry.title}`)
    await braveS3Lib.write(args.destS3Bucket, `ios/${regionalEntry.uuid}-latest.txt`, filtersUsed, args.readAcl, 'text/plain')

    braveDebugLib.log(`Saving the new content-blocking rules for ${regionalEntry.title}`)
    await braveS3Lib.write(args.destS3Bucket, `ios/${regionalEntry.uuid}-latest.json`, contentBlockingRules, args.readAcl, 'application/json')

    braveDebugLib.log(`Saving the new DAT for ${regionalEntry.title}`)
    await braveS3Lib.write(args.destS3Bucket, `ios/${regionalEntry.uuid}-latest.dat`, datBuffer, args.readAcl)
  }
}

// Converts a single list of rules (all in the same format) to content blocking and DAT representations.
//
// Returns { contentBlockingRules, datBuffer } as a JSON string and Buffer, respectively.
const convertRules = (rules, format) => {
  const filterSet = new FilterSet(true)
  filterSet.addFilters(rules, { format, rule_types: RuleTypes.NETWORK_ONLY })

  const { contentBlockingRules, filtersUsed } = filterSet.intoContentBlocking()
  braveDebugLib.log(`Successfully converted ${filtersUsed.length} into ${contentBlockingRules.length} content blocking rules`)

  braveDebugLib.log('About to serialize a DAT from the successfully converted rules')
  const iosFilterSet = new FilterSet(true)
  iosFilterSet.addFilters(filtersUsed)
  const engine = new Engine(iosFilterSet, { optimize: false })
  const iosDat = engine.serialize()
  const datBuffer = Buffer.from(iosDat)

  if (datBuffer.byteLength === 0) {
    const errMsg = 'Looks like something is wrong with adblock-rust. ' +
                   'The generated DAT was empty.'
    throw Error(errMsg)
  }
  braveDebugLib.log(`Successfully serialized rules into buffer of length ${datBuffer.byteLength}`)

  return { contentBlockingRules: JSON.stringify(contentBlockingRules), datBuffer, filtersUsed: filtersUsed.join('\n') }
}

module.exports = {
  validateArgs,
  start
}
