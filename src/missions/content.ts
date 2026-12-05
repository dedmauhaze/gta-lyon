/**
 * Contenu des missions. Les coordonnées [lat, lon] des arrêts sont recalées sur la voie carrossable la plus proche
 * (tuiles OSM précalculées) pour que le GPS y mène ; celles des lieux secrets sur la rue (piétonne ou non) la plus proche.
 * Faits historiques vérifiés ; le ton reste celui du jeu : satire lyonnaise légère.
 */

export interface Stop {
  name: string;
  at: [number, number];
  /** Rayon d'arrivée en mètres (30 par défaut). */
  r?: number;
  text: string;
}

export interface Chapter {
  id: string;
  title: string;
  era: string;
  /** Une phrase dans le journal. */
  pitch: string;
  /** Affiché au premier arrêt. */
  intro: string;
  stops: Stop[];
  /** Affiché à la fin du chapitre. */
  outro: string;
}

export interface Secret {
  id: string;
  name: string;
  /** Quartier, affiché dans le journal tant que le lieu n'est pas découvert. */
  area: string;
  at: [number, number];
  r?: number;
  text: string;
}

export const CHAPTERS: Chapter[] = [
  {
    id: 'lugdunum',
    title: 'Lugdunum',
    era: 'Antiquité',
    pitch: 'Avant les bouchons et les embouteillages, il y avait des Romains. Déjà sur la colline.',
    intro: 'En 43 av. J.-C., Lucius Munatius Plancus fonde Lugdunum sur la colline de Fourvière. La ville devient vite la capitale des Gaules : on y frappe la monnaie et on y gouverne trois provinces.',
    stops: [
      {
        name: 'Amphithéâtre des Trois Gaules',
        at: [45.77055, 4.8307],
        text: 'Inauguré en 19 apr. J.-C. au pied des pentes de la Croix-Rousse, il accueillait chaque année les délégués des 60 peuples gaulois. En 177, sainte Blandine et les martyrs de Lyon y furent livrés aux fauves. Aujourd’hui, on y croise surtout des joggeurs.',
      },
      {
        name: 'Théâtres romains de Fourvière',
        at: [45.75923, 4.82002],
        r: 35,
        text: 'Le grand théâtre, bâti sous Auguste vers 15 av. J.-C., est le plus ancien de France. Il accueillait jusqu’à 10 000 spectateurs. À côté, l’Odéon servait aux lectures et à la musique. Chaque été, les Nuits de Fourvière y font encore salle comble : les gradins n’ont pas été rembourrés depuis.',
      },
    ],
    outro: 'L’empereur Claude est né ici en 10 av. J.-C. Son discours au Sénat, gravé sur la Table claudienne, a été retrouvé en 1528 sur les pentes de la Croix-Rousse. Chapitre suivant : la Renaissance.',
  },
  {
    id: 'renaissance',
    title: 'Foires, banquiers et imprimeurs',
    era: 'XVe – XVIe siècles',
    pitch: 'Quand Lyon brassait plus d’argent que Paris et imprimait plus de livres que tout le royaume.',
    intro: 'À partir de 1463, Louis XI accorde à Lyon quatre foires franches par an. Marchands et banquiers italiens affluent : Lyon devient une place financière européenne, puis une capitale de l’imprimerie.',
    stops: [
      {
        name: 'Cathédrale Saint-Jean',
        at: [45.7607, 4.82805],
        text: 'Primatiale des Gaules, construite de 1180 à 1480. Son horloge astronomique, l’une des plus anciennes d’Europe, fait sonner ses automates plusieurs fois par jour. En 1600, Henri IV y épouse Marie de Médicis. Le parvis, lui, épouse surtout les touristes.',
      },
      {
        name: 'Loge du Change',
        at: [45.76437, 4.82905],
        r: 35,
        text: 'Juste derrière ce quai, place du Change, les banquiers des foires réglaient leurs comptes. La loge actuelle, reprise par Soufflot au XVIIIe siècle, est devenue un temple protestant en 1803. De la bourse à la prière : un classique lyonnais.',
      },
      {
        name: 'Rue Mercière',
        at: [45.76291, 4.83328],
        text: 'Au XVIe siècle, des centaines d’ateliers d’imprimerie s’alignent ici. En 1532, Rabelais, bientôt médecin à l’Hôtel-Dieu, fait paraître Pantagruel chez un imprimeur lyonnais. Aujourd’hui, la rue imprime surtout des additions de bouchon.',
      },
    ],
    outro: 'Les foires déclinent au XVIIe siècle, mais la soie prend le relais. Chapitre suivant : les canuts.',
  },
  {
    id: 'canuts',
    title: 'La colline qui travaille',
    era: 'XIXe siècle',
    pitch: 'Des métiers à tisser hauts comme des maisons et deux révoltes qui ont marqué l’histoire ouvrière.',
    intro: 'Au XIXe siècle, la Croix-Rousse compte des dizaines de milliers de métiers à tisser la soie. Les immeubles ont de hauts plafonds pour loger le métier Jacquard, mis au point par le Lyonnais Joseph Marie Jacquard au début du siècle.',
    stops: [
      {
        name: 'Place de la Croix-Rousse',
        at: [45.77569, 4.83233],
        text: 'La statue de Jacquard veille sur la place. En novembre 1831, les canuts se soulèvent pour un tarif minimum, sous la devise « Vivre en travaillant ou mourir en combattant ». Ils remettent ça en 1834. Ici, on ne dit pas « grève », on dit « bistanclaque à l’arrêt ».',
      },
      {
        name: 'Maison des Canuts',
        at: [45.77718, 4.83368],
        text: 'On y voit tourner un métier Jacquard et ses cartons perforés, ancêtres des cartes perforées de l’informatique. « Bistanclaque », c’est le bruit du métier. Les voisins de l’époque avaient donc une bande-son gratuite, jour et nuit.',
      },
      {
        name: 'Mur des Canuts',
        at: [45.7778, 4.82794],
        text: 'Peinte en 1987 et retouchée plusieurs fois depuis, cette fresque en trompe-l’œil est l’une des plus grandes d’Europe. Les personnages vieillissent à chaque restauration, ce qui n’arrive jamais aux vrais Lyonnais.',
      },
    ],
    outro: 'La « colline qui travaille » fait face à Fourvière, « la colline qui prie ». Chapitre suivant : les lumières.',
  },
  {
    id: 'lumieres',
    title: 'La ville des Lumières',
    era: 'XIXe siècle',
    pitch: 'Une Vierge, des lampions et une tour que les Parisiens ont copiée en plus grand (ou l’inverse).',
    intro: 'Le 8 décembre 1852, la statue dorée de la Vierge doit être inaugurée sur la chapelle de Fourvière. Le mauvais temps fait annuler une partie des festivités ; le ciel se dégage le soir et les Lyonnais posent des lumignons sur leurs fenêtres. La Fête des Lumières est née.',
    stops: [
      {
        name: 'Basilique Notre-Dame de Fourvière',
        at: [45.76261, 4.82265],
        text: 'Construite à partir de 1872 après un vœu fait pendant la guerre de 1870, elle domine la ville. Les Lyonnais la surnomment « l’éléphant renversé » à cause de ses quatre tours. Elle n’a jamais protesté.',
      },
      {
        name: 'Tour métallique de Fourvière',
        at: [45.76393, 4.82251],
        text: 'Érigée en 1894, elle aurait été voulue plus haute que la basilique, au grand dam du clergé. Elle porte aujourd’hui des antennes de télévision. Sa ressemblance avec une autre tour, parisienne, n’est qu’une coïncidence. Évidemment.',
      },
      {
        name: 'Fontaine Bartholdi',
        at: [45.76727, 4.83354],
        r: 35,
        text: 'Œuvre d’Auguste Bartholdi, le sculpteur de la statue de la Liberté, elle devait d’abord aller à Bordeaux. Lyon l’a récupérée et installée place des Terreaux en 1892. Les Bordelais ne l’ont toujours pas digéré, nous non plus d’ailleurs.',
      },
    ],
    outro: 'Trois ans plus tard, en 1895, les frères Lumière tournent à Monplaisir La Sortie de l’usine Lumière, l’un des premiers films. Lyon invente aussi le cinéma. Chapitre suivant : la Résistance.',
  },
  {
    id: 'resistance',
    title: 'Capitale de la Résistance',
    era: '1940 – 1944',
    pitch: 'Les traboules ont servi à autre chose qu’à semer les touristes.',
    intro: 'Pendant la Seconde Guerre mondiale, Lyon est un centre majeur de la Résistance. Les traboules permettent d’échapper aux contrôles, et Jean Moulin y unifie les mouvements avant son arrestation à Caluire en juin 1943.',
    stops: [
      {
        name: 'Place Bellecour',
        at: [45.7568, 4.83172],
        r: 35,
        text: 'Le 27 juillet 1944, cinq résistants sont fusillés devant le café du Moulin à Vent, à l’angle de la place. Le monument du Veilleur de pierre leur rend hommage. Prenez un instant : ici, on ne klaxonne pas.',
      },
      {
        name: 'Centre d’histoire de la Résistance et de la Déportation',
        at: [45.7462, 4.83576],
        text: 'Ces bâtiments de l’ancienne École du service de santé militaire ont abrité la Gestapo de Klaus Barbie en 1943 et 1944. On y a installé le musée en 1992. Le procès Barbie s’est tenu à Lyon en 1987.',
      },
    ],
    outro: 'Lyon est libérée le 3 septembre 1944. Chapitre suivant, plus léger : on passe à table.',
  },
  {
    id: 'gastronomie',
    title: 'Capitale de la gastronomie',
    era: 'XXe siècle – aujourd’hui',
    pitch: 'Des mères lyonnaises à Paul Bocuse : la seule mission où l’objectif est de prendre du poids.',
    intro: 'Au début du XXe siècle, les « mères lyonnaises », cuisinières sorties des maisons bourgeoises, ouvrent leurs propres tables. Eugénie Brazier obtient trois étoiles dès 1933. Un certain Paul Bocuse fera son apprentissage chez elle.',
    stops: [
      {
        name: 'Halles de Lyon Paul Bocuse',
        at: [45.76243, 4.85092],
        r: 35,
        text: 'Les halles de la Part-Dieu portent le nom de Paul Bocuse depuis 2006. Quenelles, cervelle de canut, saucisson brioché, praline rose : ici, le régime est une légende urbaine.',
      },
      {
        name: 'Grand Hôtel-Dieu',
        at: [45.75861, 4.83706],
        text: 'Hôpital pendant plus de huit siècles, son dôme est signé Soufflot. Rabelais y a été médecin. Il accueille aujourd’hui la Cité internationale de la gastronomie : on y soigne désormais les estomacs.',
      },
      {
        name: 'Fresque des Lyonnais',
        at: [45.76823, 4.82803],
        text: 'Trente personnages célèbres peints sur six étages, de l’empereur Claude à Paul Bocuse en passant par les frères Lumière et l’abbé Pierre. Cherchez Guignol : il est forcément là, un Lyonnais ne rate jamais une photo de groupe.',
      },
    ],
    outro: 'Vous avez fait le tour de deux mille ans d’histoire lyonnaise. Reste à trouver les lieux secrets : ils ne sont sur aucune carte.',
  },
];

export const SECRETS: Secret[] = [
  {
    id: 'longue-traboule', name: 'La Longue Traboule', area: 'Vieux Lyon', at: [45.76235, 4.82656],
    text: 'Du 54 rue Saint-Jean au 27 rue du Bœuf, elle traverse quatre immeubles et leurs cours. Les traboules permettaient de passer d’une rue à l’autre à l’abri, par exemple pour transporter la soie. Poussez la porte doucement : des gens habitent ici.',
  },
  {
    id: 'tour-rose', name: 'La Tour Rose', area: 'Vieux Lyon', at: [45.76288, 4.82715],
    text: 'Dans la cour de la maison du Crible, une tour d’escalier couleur rose orangé, bâtie au XVIIe siècle. C’est l’une des plus photographiées du Vieux Lyon, mais il faut savoir quelle porte pousser.',
  },
  {
    id: 'traboule-gouverneur', name: 'La traboule du Gouverneur', area: 'Vieux Lyon', at: [45.7638, 4.82906],
    text: 'Une enfilade de cours et d’escaliers près de l’ancien palais du gouverneur, à deux pas de la rue Saint-Jean. Idéal pour échapper à la foule de la rue Saint-Jean, et accessoirement à la pluie.',
  },
  {
    id: 'cour-voraces', name: 'La cour des Voraces', area: 'Pentes de la Croix-Rousse', at: [45.77216, 4.83453],
    text: 'Un escalier monumental de six étages en façade, dans une cour intérieure. Les « Voraces » étaient une société de canuts qui s’y réunissaient, notamment lors de la révolte de 1848. Le nom viendrait de leur appétit pour le vin servi au pot.',
  },
  {
    id: 'passage-thiaffait', name: 'Le passage Thiaffait', area: 'Pentes de la Croix-Rousse', at: [45.76978, 4.83319],
    text: 'Un passage en escaliers longtemps délabré, réhabilité au début des années 2000 pour accueillir de jeunes créateurs. On y vient pour une robe, on repart avec un vase.',
  },
  {
    id: 'gros-caillou', name: 'Le Gros Caillou', area: 'Croix-Rousse', at: [45.77446, 4.83495],
    text: 'Un bloc de quartzite apporté des Alpes par un glacier, mis au jour lors du creusement du funiculaire de la Croix-Rousse et installé ici en 1892. Le plus vieux Croix-Roussien du quartier, et le moins bavard.',
  },
  {
    id: 'rosa-mir', name: 'Le jardin Rosa Mir', area: 'Croix-Rousse', at: [45.78075, 4.83213],
    text: 'Un jardin de colonnes et de murs incrustés de coquillages, bâti pendant plus de vingt ans par Jules Senis Mir, maçon d’origine espagnole, en hommage à sa mère après une guérison inespérée. Il n’ouvre que certains jours : votre minicarte, elle, est ouverte toute l’année.',
  },
  {
    id: 'maison-brunet', name: 'La maison Brunet', area: 'Pentes de la Croix-Rousse', at: [45.76948, 4.82542],
    text: 'Place Rouville, on prête à cet immeuble de canuts un calendrier caché : 365 fenêtres, 52 appartements, 7 étages. Comptez-les vous-même, personne d’autre ne l’a fait depuis longtemps.',
  },
  {
    id: 'jardin-rosaire', name: 'Le jardin du Rosaire', area: 'Fourvière', at: [45.76245, 4.82481],
    text: 'Un jardin en terrasses qui descend de la basilique vers le Vieux Lyon. Calme, ombragé et sans voiture, il vous rappelle que vous êtes en voiture.',
  },
  {
    id: 'gourguillon', name: 'La montée du Gourguillon', area: 'Saint-Georges', at: [45.75865, 4.82365],
    text: 'L’un des plus vieux chemins de Lyon, raide et pavé, qui relie la Saône à la ville haute ; on le dit d’origine romaine. Au détour, l’impasse Turquet garde ses galeries de bois. Vos amortisseurs s’en souviendront.',
  },
  {
    id: 'traboule-merciere', name: 'La traboule de la rue Mercière', area: 'Presqu’île', at: [45.76253, 4.83276],
    text: 'Du 58 rue Mercière au 27 quai Saint-Antoine, l’une des rares traboules de la Presqu’île, cachée entre deux terrasses de restaurant. On y passe plus vite qu’on ne passe commande.',
  },
  {
    id: 'ainay', name: 'Les colonnes d’Ainay', area: 'Presqu’île sud', at: [45.75384, 4.82755],
    text: 'La basilique Saint-Martin d’Ainay, romane, cache quatre colonnes de granit qui proviendraient de l’autel fédéral des Trois Gaules, sciées en deux pour l’occasion. Le recyclage, à Lyon, ça ne date pas d’hier.',
  },
  {
    id: 'curiosites', name: 'Le jardin des Curiosités', area: 'Saint-Just', at: [45.75445, 4.82081],
    text: 'Un petit belvédère caché sur la colline de Saint-Just, avec l’une des plus belles vues sur la ville, sans la foule de l’esplanade de Fourvière. Les Lyonnais le gardent pour eux. Maintenant, vous aussi.',
  },
];
